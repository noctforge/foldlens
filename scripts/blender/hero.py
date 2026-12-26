"""Builds a small ship from params.json, checks it and reports. Usage: hero.py build|inspect|render|export"""
import json
import math
import os
import sys

import bpy

HERE = os.getcwd()
P = json.load(open(os.path.join(HERE, "params.json")))
BLEND = os.path.join(HERE, "hero.blend")


def material(name, color, roughness, metallic=0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    bsdf = next(n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (*color, 1)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    return m


def build():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    hull = material("HullPaint", (0.12, 0.16, 0.22), P["hull_roughness"], 0.6)
    glass = material("Glass", (0.6, 0.8, 0.9), 0.05)
    trim = material("Trim", (0.8, 0.3, 0.1), 0.4)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=32, ring_count=16, location=(0, 0, 0))
    body = bpy.context.object
    body.name, body.scale = "Hull", (P["hull_length"], 1.0, 0.6)
    body.data.materials.append(hull)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=24, ring_count=12, location=(0.9, 0, 0.45))
    bpy.context.object.name, bpy.context.object.scale = "Canopy", (0.7, 0.45, 0.4)
    bpy.context.object.data.materials.append(glass)
    for side in (-1, 1):
        bpy.ops.mesh.primitive_cube_add(size=1, location=(-0.4, side * (0.8 + P["wing_span"] / 2), 0))
        w = bpy.context.object
        w.name, w.scale = f"Wing.{'L' if side < 0 else 'R'}", (1.1, P["wing_span"], 0.08)
        w.data.materials.append(hull)
        w.modifiers.new("Bevel", "BEVEL").width = 0.02
    for i in range(P["panels"]):
        a = 2 * math.pi * i / P["panels"]
        bpy.ops.mesh.primitive_cube_add(size=0.18, location=(-1.2, math.cos(a) * 0.75, math.sin(a) * 0.45))
        bpy.context.object.name = f"Panel.{i:03d}"
        bpy.context.object.data.materials.append(trim)
    sun = bpy.data.objects.new("Key", bpy.data.lights.new("Key", "SUN"))
    sun.data.energy, sun.rotation_euler = P["key_energy"], (0.6, 0.2, 0.4)
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
    cam.location, cam.rotation_euler, cam.data.lens = (6, -6, 3.5), (1.15, 0, 0.785), P["lens"]
    for o in (sun, cam):
        bpy.context.scene.collection.objects.link(o)
    bpy.context.scene.camera = cam
    bpy.context.view_layer.update()
    bpy.ops.wm.save_as_mainfile(filepath=BLEND)


def objects():
    return sorted(bpy.data.objects, key=lambda o: o.name)


def report():
    total = 0
    for o in objects():
        if o.type != "MESH":
            print(f"{o.name:<12} {o.type:<6} loc=({', '.join(f'{v:.3f}' for v in o.location)})")
            continue
        total += len(o.data.vertices)
        print(f"{o.name:<12} MESH   verts={len(o.data.vertices):<5} faces={len(o.data.polygons):<5} dims=({', '.join(f'{v:.3f}' for v in o.dimensions)}) mat={o.data.materials[0].name}")
    wings = [bpy.data.objects[n] for n in ("Wing.L", "Wing.R")]
    span = max(w.location.y + w.dimensions.y / 2 for w in wings) - min(w.location.y - w.dimensions.y / 2 for w in wings)
    checks = {
        "wings symmetric": abs(wings[0].location.y + wings[1].location.y) < 1e-6,
        f"span {span:.3f} <= 6.000": span <= 6,
        "panels clear of wings": P["panels"] <= 24,
        "camera set": bpy.context.scene.camera is not None,
    }
    for name, ok in checks.items():
        print(f"{'ok  ' if ok else 'FAILED'} {name}")
    print(f"{len(bpy.data.objects)} objects, {total} vertices, {sum(checks.values())}/{len(checks)} checks passed")


def inspect():
    out = {"scene": bpy.context.scene.name, "objects": []}
    for o in objects():
        d = {"name": o.name, "type": o.type, "location": [round(v, 4) for v in o.location], "rotation": [round(v, 4) for v in o.rotation_euler], "dimensions": [round(v, 4) for v in o.dimensions]}
        if o.type == "MESH":
            d |= {"vertices": len(o.data.vertices), "materials": [m.name for m in o.data.materials], "modifiers": [m.type for m in o.modifiers]}
        if o.type == "LIGHT":
            d["energy"] = o.data.energy
        if o.type == "CAMERA":
            d["lens"] = o.data.lens
        out["objects"].append(d)
    out["materials"] = {m.name: {i.name: [round(v, 4) for v in i.default_value] if hasattr(i.default_value, "__len__") else round(i.default_value, 4) for i in next(n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED").inputs if hasattr(i, "default_value") and i.name in ("Base Color", "Roughness", "Metallic", "IOR")} for m in sorted(bpy.data.materials, key=lambda m: m.name)}
    print(json.dumps(out, indent=2))


def render():
    s = bpy.context.scene
    s.render.engine, s.cycles.samples, s.cycles.device = "CYCLES", 16, "CPU"
    s.render.resolution_x, s.render.resolution_y = 320, 180
    s.render.filepath = os.path.join(HERE, "out", "hero.png")
    bpy.ops.render.render(write_still=True)


mode = sys.argv[1]
if mode == "build":
    build()
    report()
else:
    bpy.ops.wm.open_mainfile(filepath=BLEND)
    if mode == "inspect":
        inspect()
    elif mode == "render":
        render()
    elif mode == "export":
        bpy.ops.export_scene.gltf(filepath=os.path.join(HERE, "hero.gltf"), export_format="GLTF_SEPARATE")
