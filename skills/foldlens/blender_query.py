"""Small, read-only Blender queries for MCP or Blender's Python console.

Copy this file into a single execute_blender_code call when shared files are
unavailable. Then print(foldlens_query_json(spec)). It never edits the scene,
changes frames, imports assets, reads files, or runs code supplied in spec.
"""
import json
import math

import bpy

MAX_NAMES = 64
MAX_PAGE = 64

def _vec(v):
    return [float(x) for x in v]

def _matrix(m):
    return [_vec(row) for row in m]

def _name(v):
    return v.name if v is not None else None

def _mesh_count(o, prop):
    if o.type != "MESH":
        raise ValueError("requires a mesh object")
    return len(getattr(o.data, prop))

def _typed_data(o, kind, prop):
    if o.type != kind:
        raise ValueError("requires a " + kind.lower() + " object")
    return getattr(o.data, prop)

def _bounds(o):
    # Mesh/object-local bounding box transformed to current world coordinates.
    from mathutils import Vector
    if all(tuple(c) == (-1.0, -1.0, -1.0) for c in o.bound_box):
        raise ValueError("bounding box unavailable")
    corners = [o.matrix_world @ Vector(c) for c in o.bound_box]
    return {"min": [min(c[i] for c in corners) for i in range(3)],
            "max": [max(c[i] for c in corners) for i in range(3)]}

OBJECT_FIELDS = {
    "type": lambda o: o.type,
    "location": lambda o: _vec(o.location),
    "rotation_euler": lambda o: _vec(o.rotation_euler),
    "rotation_quaternion": lambda o: _vec(o.rotation_quaternion),
    "rotation_mode": lambda o: o.rotation_mode,
    "scale": lambda o: _vec(o.scale),
    "dimensions": lambda o: _vec(o.dimensions),
    "matrix_world": lambda o: _matrix(o.matrix_world),
    "bounds_world": _bounds,
    "parent": lambda o: _name(o.parent),
    "data": lambda o: _name(o.data),
    "vertices": lambda o: _mesh_count(o, "vertices"),
    "edges": lambda o: _mesh_count(o, "edges"),
    "faces": lambda o: _mesh_count(o, "polygons"),
    "materials": lambda o: [_name(s.material) for s in o.material_slots],
    "modifiers": lambda o: [{"name": m.name, "type": m.type} for m in o.modifiers],
    "hide_render": lambda o: bool(o.hide_render),
    "visible": lambda o: bool(o.visible_get()),
    "camera_lens": lambda o: float(_typed_data(o, "CAMERA", "lens")),
    "light_energy": lambda o: float(_typed_data(o, "LIGHT", "energy")),
    "action": lambda o: _name(o.animation_data.action) if o.animation_data else None,
}
SCENE_FIELDS = {
    "name": lambda s: s.name,
    "frame": lambda s: s.frame_current,
    "frame_start": lambda s: s.frame_start,
    "frame_end": lambda s: s.frame_end,
    "camera": lambda s: _name(s.camera),
    "objects_count": lambda s: len(s.objects),
    "render_engine": lambda s: s.render.engine,
    "resolution": lambda s: [s.render.resolution_x, s.render.resolution_y, s.render.resolution_percentage],
    "fps": lambda s: s.render.fps / s.render.fps_base,
}
BONE_FIELDS = {
    "location": lambda b: _vec(b.location),
    "rotation_mode": lambda b: b.rotation_mode,
    "rotation_euler": lambda b: _vec(b.rotation_euler),
    "rotation_quaternion": lambda b: _vec(b.rotation_quaternion),
    "scale": lambda b: _vec(b.scale),
    "matrix": lambda b: _matrix(b.matrix),
    "head": lambda b: _vec(b.head),
    "tail": lambda b: _vec(b.tail),
    "parent": lambda b: _name(b.parent),
}
MATERIAL_FIELDS = {
    "base_color": "Base Color",
    "roughness": "Roughness",
    "metallic": "Metallic",
    "ior": "IOR",
    "alpha": "Alpha",
}

def _section(x, keys, name):
    if not isinstance(x, dict):
        raise ValueError(name + " must be an object")
    if any(not isinstance(k, str) for k in x):
        raise ValueError(name + " keys must be strings")
    unknown = set(x) - keys
    if unknown:
        raise ValueError(name + ": unknown keys " + ", ".join(sorted(unknown)))
    return x

def _strings(value, name, maximum=MAX_NAMES):
    if not isinstance(value, list) or not value or len(value) > maximum:
        raise ValueError(name + " must contain 1-" + str(maximum) + " strings")
    if any(not isinstance(x, str) or not x or len(x) > 256 for x in value):
        raise ValueError(name + " contains an invalid name")
    if len(set(value)) != len(value):
        raise ValueError(name + " contains duplicate names")
    return value

def _fields(value, allowed, name):
    fields = _strings(value, name, len(allowed))
    unknown = set(fields) - set(allowed)
    if unknown:
        raise ValueError(name + ": unsupported fields " + ", ".join(sorted(unknown)))
    return fields

def _page(x, key, default, min_value, max_value):
    value = x.get(key, default)
    if type(value) is not int or not min_value <= value <= max_value:
        raise ValueError(key + " is out of range")
    return value

def _safe_value(v):
    # Do not silently turn infinities/NaNs into lossy JSON or JavaScript strings.
    if isinstance(v, float) and not math.isfinite(v):
        raise ValueError("non-finite number")
    if isinstance(v, (list, tuple)):
        return [_safe_value(x) for x in v]
    if isinstance(v, dict):
        return {k: _safe_value(x) for k, x in v.items()}
    return v

def _read(obj, fields, readers, kind, name, errors):
    result = {}
    for field in fields:
        try:
            result[field] = _safe_value(readers[field](obj))
        except (AttributeError, KeyError, RuntimeError, TypeError, ValueError, ReferenceError) as exc:
            errors.append({"kind": kind, "name": name, "field": field, "error": str(exc)})
    return result

def _material_input(material, field):
    nodes = [n for n in material.node_tree.nodes if n.type == "BSDF_PRINCIPLED"] if material.use_nodes and material.node_tree else []
    if len(nodes) != 1:
        raise ValueError("expected exactly one Principled BSDF; found " + str(len(nodes)))
    socket = nodes[0].inputs.get(MATERIAL_FIELDS[field])
    if socket is None:
        raise ValueError("socket unavailable in this Blender version")
    if socket.is_linked:
        raise ValueError("socket is linked; default value is not the effective value")
    value = socket.default_value
    return _vec(value) if hasattr(value, "__len__") else float(value)

def foldlens_query(spec):
    """Return only requested scene facts. Invalid requests raise ValueError;
    missing names, incompatible data and unavailable fields appear in errors.
    Object/bone transforms are current-frame values, not sampled animation.
    """
    spec = _section(spec, {"scene", "list_objects", "objects", "materials", "pose_bones"}, "query")
    if not spec:
        raise ValueError("query must request at least one section")
    scene = bpy.context.scene
    out, errors = {}, []
    if "scene" in spec:
        fields = _fields(spec["scene"], SCENE_FIELDS, "scene fields")
        out["scene"] = _read(scene, fields, SCENE_FIELDS, "scene", scene.name, errors)
    if "list_objects" in spec:
        x = _section(spec["list_objects"], {"prefix", "type", "offset", "limit"}, "list_objects")
        prefix, kind = x.get("prefix", ""), x.get("type")
        if not isinstance(prefix, str) or len(prefix) > 256 or (kind is not None and not isinstance(kind, str)):
            raise ValueError("invalid object filter")
        offset, limit = _page(x, "offset", 0, 0, 10000000), _page(x, "limit", 20, 1, MAX_PAGE)
        items = sorted((o for o in scene.objects if o.name.startswith(prefix) and (kind is None or o.type == kind)), key=lambda o: o.name)
        page = items[offset:offset + limit]
        out["list_objects"] = {
            "total": len(items), "offset": offset,
            "next_offset": offset + limit if offset + limit < len(items) else None,
            "items": [{"name": o.name, "type": o.type} for o in page],
        }
    if "objects" in spec:
        x = _section(spec["objects"], {"names", "fields", "items"}, "objects")
        if "items" in x:
            if "names" in x or "fields" in x:
                raise ValueError("objects: use items OR names and fields")
            if not isinstance(x["items"], dict):
                raise ValueError("objects.items must map names to requested fields")
            names = _strings(list(x["items"]), "object names")
            requests = [(name, _fields(x["items"][name], OBJECT_FIELDS, "object fields")) for name in names]
        else:
            names = _strings(x.get("names"), "object names")
            fields = _fields(x.get("fields"), OBJECT_FIELDS, "object fields")
            requests = [(name, fields) for name in names]
        out["objects"] = {}
        for name, fields in requests:
            o = scene.objects.get(name)
            if o is None:
                errors.append({"kind": "object", "name": name, "error": "not found in active scene"})
            else:
                out["objects"][name] = _read(o, fields, OBJECT_FIELDS, "object", name, errors)
    if "materials" in spec:
        x = _section(spec["materials"], {"names", "fields"}, "materials")
        names, fields = _strings(x.get("names"), "material names"), _fields(x.get("fields"), MATERIAL_FIELDS, "material fields")
        readers = {f: (lambda m, field=f: _material_input(m, field)) for f in fields}
        out["materials"] = {}
        for name in names:
            material = bpy.data.materials.get(name)
            if material is None:
                errors.append({"kind": "material", "name": name, "error": "not found"})
            else:
                out["materials"][name] = _read(material, fields, readers, "material", name, errors)
    if "pose_bones" in spec:
        x = _section(spec["pose_bones"], {"armature", "names", "fields"}, "pose_bones")
        armature = x.get("armature")
        _strings([armature], "armature name", 1)
        names, fields = _strings(x.get("names"), "bone names"), _fields(x.get("fields"), BONE_FIELDS, "bone fields")
        out["pose_bones"] = {"armature": armature, "bones": {}}
        obj = scene.objects.get(armature)
        if obj is None or obj.type != "ARMATURE" or obj.pose is None:
            errors.append({"kind": "armature", "name": armature, "error": "not found in active scene"})
        else:
            for name in names:
                bone = obj.pose.bones.get(name)
                if bone is None:
                    errors.append({"kind": "pose_bone", "name": name, "error": "not found"})
                else:
                    out["pose_bones"]["bones"][name] = _read(bone, fields, BONE_FIELDS, "pose_bone", name, errors)
    if errors:
        out["errors"] = errors
    return out

def foldlens_query_json(spec):
    return json.dumps(foldlens_query(spec), ensure_ascii=False, allow_nan=False, separators=(",", ":"))
