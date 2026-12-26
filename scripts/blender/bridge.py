"""Stands in for the blender-mcp add-on where Blender has no window: same socket protocol, real bpy."""
import contextlib
import io
import json
import socket
import traceback

import bpy

bpy.ops.wm.read_factory_settings(use_empty=True)
srv = socket.create_server(("127.0.0.1", 9876))
print("ready", flush=True)
while True:
    conn, _ = srv.accept()
    data = b""
    with conn:
        while chunk := conn.recv(65536):
            data += chunk
            try:
                cmd = json.loads(data)
            except ValueError:
                continue
            data = b""
            if cmd["type"] != "execute_code":
                reply = {"status": "error", "message": f"Unknown command type: {cmd['type']}"}
            else:
                out = io.StringIO()
                try:
                    with contextlib.redirect_stdout(out):
                        exec(cmd["params"]["code"], {"bpy": bpy, "__name__": "__main__"})
                    reply = {"status": "success", "result": {"executed": True, "result": out.getvalue()}}
                except Exception as e:
                    detail = {"exception_type": type(e).__name__, "message": str(e), "traceback": traceback.format_exc()}
                    reply = {"status": "error", "message": json.dumps(detail)}
            conn.sendall(json.dumps(reply).encode())
