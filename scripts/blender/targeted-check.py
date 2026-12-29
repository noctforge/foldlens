"""Separate headless Blender benchmark + integration tests for the query helper.

Run from anywhere: blender -b --factory-startup -t 1 --python scripts/blender/targeted-check.py
Uses only a fresh temporary scene and a temporary directory. No user files or
existing scenes are opened. Counts bytes of Python outputs, not model tokens,
and does not modify the original recorded-session fixture.
"""
from contextlib import redirect_stdout
import io
import json
import math
import os
from pathlib import Path
import runpy
import tempfile

import bpy

ROOT = Path(__file__).resolve().parents[2]
HELPER = runpy.run_path(str(ROOT / "skills/foldlens/blender_query.py"))
query = HELPER["foldlens_query"]
query_json = HELPER["foldlens_query_json"]

def capture(fn):
    stream = io.StringIO()
    with redirect_stdout(stream):
        fn()
    return stream.getvalue()

def size(text):
    return len(text.encode("utf-8"))

def near(a, b):
    return math.isclose(a, b, abs_tol=1e-5)

def verification(params):
    request = {
        "scene": ["camera", "objects_count"],
        "objects": {"items": {
            "Hull": ["dimensions", "vertices"],
            "Wing.L": ["location", "dimensions"],
            "Wing.R": ["location", "dimensions"],
            "Cam": ["camera_lens"],
            "Key": ["light_energy"],
        }},
        "materials": {"names": ["HullPaint"], "fields": ["roughness"]},
    }
    data = query(request)
    assert not data.get("errors"), data
    obj = data["objects"]
    l, r = obj["Wing.L"], obj["Wing.R"]
    span = max(x["location"][1] + x["dimensions"][1] / 2 for x in (l, r)) - min(x["location"][1] - x["dimensions"][1] / 2 for x in (l, r))
    checks = {
        "wings_symmetric": near(l["location"][1] + r["location"][1], 0),
        "span_ok": span <= 6.0,
        "panels_clear": sum(o.name.startswith("Panel.") for o in bpy.context.scene.objects) <= 24,
        "camera_set": data["scene"]["camera"] == "Cam",
        "requested_wing_span": near(l["dimensions"][1], params["wing_span"]) and near(r["dimensions"][1], params["wing_span"]),
        "requested_hull_length": near(obj["Hull"]["dimensions"][0], params["hull_length"] * 2),
        "requested_light_energy": near(obj["Key"]["light_energy"], params["key_energy"]),
        "requested_lens": near(obj["Cam"]["camera_lens"], params["lens"]),
        "requested_roughness": near(data["materials"]["HullPaint"]["roughness"], params["hull_roughness"]),
        "object_count": data["scene"]["objects_count"] == params["panels"] + 6,
    }
    assert all(checks.values()), (params, checks)
    assert len(checks) == 10
    facts = {
        "span": span, "wing_span": l["dimensions"][1],
        "hull_dimensions": obj["Hull"]["dimensions"], "hull_vertices": obj["Hull"]["vertices"],
        "light_energy": obj["Key"]["light_energy"], "lens": obj["Cam"]["camera_lens"],
        "roughness": data["materials"]["HullPaint"]["roughness"],
        "objects": data["scene"]["objects_count"], "camera": data["scene"]["camera"],
    }
    return json.dumps({"ok": all(checks.values()), "checks": checks, "span": span, "values": data},
                      separators=(",", ":"), ensure_ascii=False), facts, checks

def state():
    s = bpy.context.scene
    return (
        s.name, s.frame_current, s.camera.name if s.camera else None,
        tuple(sorted((o.name, o.type, tuple(o.location), tuple(o.scale)) for o in s.objects)),
        tuple(sorted(o.name for o in bpy.context.selected_objects)),
        bpy.context.mode,
        len(bpy.data.materials),
    )

def integration_tests():
    before = state()
    page = query({"list_objects": {"prefix": "Panel.", "limit": 5}})
    assert page["list_objects"]["total"] == 12 and page["list_objects"]["next_offset"] == 5
    second = query({"list_objects": {"prefix": "Panel.", "offset": 5, "limit": 5}})
    assert second["list_objects"]["items"][0]["name"] == "Panel.005"
    missing = query({"objects": {"names": ["absent", "Cam"], "fields": ["vertices"]}})
    assert len(missing["errors"]) == 2
    assert missing["objects"]["Cam"] == {}
    props = query({"objects": {"items": {"Cam": ["camera_lens"], "Hull": ["bounds_world", "vertices"]}}})
    assert len(props["objects"]["Hull"]["bounds_world"]["min"]) == 3
    assert props["objects"]["Hull"]["vertices"] > 0
    assert json.loads(query_json({"scene": ["name"]}))["scene"]["name"] == bpy.context.scene.name
    for bad in (
        {"objects": {"names": ["Hull"], "fields": ["unknown"]}},
        {"objects": {"names": ["Hull"], "fields": ["location"], "items": {"Hull": ["scale"]}}},
        {"list_objects": {"limit": 1000}},
        {"list_objects": {"offset": True}},
        {"pose_bones": {"armature": None, "names": ["Bone"], "fields": ["location"]}},
        {"eval": "bpy.ops.wm.read_factory_settings()"},
    ):
        try:
            query(bad)
            raise AssertionError("invalid query accepted")
        except ValueError:
            pass
    assert state() == before, "query changed the scene"

    # Test pose queries on a temporary armature: verify current frame and mode are untouched.
    bpy.ops.object.armature_add()
    rig = bpy.context.object
    rig.name = "FoldLensTestRig"
    bone = rig.pose.bones[0]
    bone.location = (0.25, 0.5, 1.5)
    before = state()
    response = query({"pose_bones": {"armature": rig.name, "names": [bone.name, "absent"], "fields": ["location", "rotation_mode"]}})
    assert response["pose_bones"]["bones"][bone.name]["location"] == [0.25, 0.5, 1.5]
    assert response["errors"][0]["name"] == "absent"
    assert state() == before
    # Linked shaders are reported as unknown rather than a misleading default value.
    m = bpy.data.materials["HullPaint"]
    bsdf = next(n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    value = m.node_tree.nodes.new("ShaderNodeValue")
    link = m.node_tree.links.new(value.outputs[0], bsdf.inputs["Roughness"])
    response = query({"materials": {"names": [m.name], "fields": ["roughness"]}})
    assert response["errors"][0]["field"] == "roughness"
    m.node_tree.links.remove(link)

def main():
    params = {"hull_length": 2.4, "hull_roughness": 0.35, "wing_span": 1.6, "panels": 12, "key_energy": 3, "lens": 50}
    tweaks = [{}, {"wing_span": 1.9}, {"hull_roughness": 0.22}, {"key_energy": 4.5}, {"lens": 35}, {"hull_length": 2.8}, {"wing_span": 1.7, "key_energy": 4}]
    old_cwd = os.getcwd()
    with tempfile.TemporaryDirectory(prefix="foldlens-blender-targeted-") as tmp:
        os.chdir(tmp)
        try:
            Path("params.json").write_text(json.dumps(params))
            source = (ROOT / "scripts/blender/hero.py").read_text().split("\nmode = sys.argv[1]")[0]
            scope = {"__name__": "__foldlens_test__"}
            exec(compile(source, "hero.py", "exec"), scope)
            broad_bytes = targeted_bytes = delta_bytes = 0
            previous, reconstructed = {}, {}
            for change in tweaks:
                params.update(change)
                scope["P"].update(params)
                scope["build"]()
                broad_report = capture(scope["report"])
                broad_inspect = capture(scope["inspect"])
                assert "4/4 checks passed" in broad_report
                parsed = json.loads(broad_inspect)
                assert len(parsed["objects"]) == params["panels"] + 6
                # Evaluate both reports on exactly the same scene. Independently check that querying is read-only.
                prior = state()
                short, facts, checks = verification(params)
                # A single agent-owned verification loop may report a baseline and changed facts.
                # The complete selected values remain in the independent verification so this test
                # proves the compact reports reconstruct every decision-relevant value.
                delta = {k: v for k, v in facts.items() if k not in previous or previous[k] != v}
                packet = {"ok": all(checks.values()), "checked": len(checks), "baseline" if not previous else "changes": delta}
                encoded = json.dumps(packet, separators=(",", ":"), ensure_ascii=False)
                decoded = json.loads(encoded)
                reconstructed.update(decoded.get("baseline", decoded.get("changes", {})))
                assert reconstructed == facts, "compact reporting lost a decision-relevant fact"
                previous = facts
                delta_bytes += size(encoded)
                assert state() == prior
                assert capture(scope["inspect"]) == broad_inspect
                broad_bytes += size(broad_report) + size(broad_inspect)
                targeted_bytes += size(short)
            integration_tests()
        finally:
            os.chdir(old_cwd)
    print("FOLDLENS_TARGETED_RESULT " + json.dumps({
        "blender": bpy.app.version_string, "iterations": len(tweaks), "checks_per_iteration": 10,
        "broad_report_payload_bytes": broad_bytes, "targeted_query_payload_bytes": targeted_bytes,
        "saving_percent": round(100 * (1 - targeted_bytes / broad_bytes), 2),
        "verified_change_report_bytes": delta_bytes,
        "verified_change_report_saving_percent": round(100 * (1 - delta_bytes / broad_bytes), 2),
        "broad_report_and_inspect_calls": len(tweaks) * 2, "combined_edit_and_verify_calls": len(tweaks),
        "integration_tests": "passed", "note": "same actual scene per iteration; Python report bytes, not end-to-end MCP or agent-token savings"
    }))
main()
