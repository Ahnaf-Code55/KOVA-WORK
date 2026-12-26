import functools
import http.server
import pathlib
import sys
import threading


class PreviewHandler(http.server.SimpleHTTPRequestHandler):
    def send_head(self):
        root = pathlib.Path(self.directory).resolve()
        target = pathlib.Path(self.translate_path(self.path)).resolve()
        try:
            relative = target.relative_to(root)
        except ValueError:
            self.send_error(403)
            return None
        if any(part.startswith(".") for part in relative.parts):
            self.send_error(403)
            return None
        return super().send_head()

    def list_directory(self, path):
        self.send_error(403)
        return None


handler = functools.partial(PreviewHandler, directory=sys.argv[1])
with http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[2])), handler) as server:
    def watch_parent():
        sys.stdin.buffer.read()
        server.shutdown()

    threading.Thread(target=watch_parent, daemon=True).start()
    print("Serving HTTP", flush=True)
    server.serve_forever()
