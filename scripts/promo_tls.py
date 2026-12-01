#!/usr/bin/env python3
"""Serve the staged site over HTTPS under the real site's name for browser-window screenshots.

The promo "browser" jobs open a visible Chrome window on matthewcodergamer.github.io (mapped to
this machine with --host-resolver-rules) so the screenshots show the real tab and address bar
while the page is the build under test. Chrome trusts this certificate through
--ignore-certificate-errors-spki-list with the hash printed by `gen`.

  promo_tls.py gen DIR HOST          -> DIR/cert.pem, DIR/key.pem, DIR/spki.txt
  promo_tls.py serve ROOT PORT DIR   -> HTTPS static server for ROOT
"""
import base64
import datetime
import functools
import hashlib
import http.server
import os
import ssl
import sys


def gen(out_dir, host):
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    os.makedirs(out_dir, exist_ok=True)
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, host)])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder()
            .subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(hours=1))
            .not_valid_after(now + datetime.timedelta(days=3))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName(host)]), critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.ExtendedKeyUsage([x509.oid.ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
            .sign(key, hashes.SHA256()))
    with open(os.path.join(out_dir, "key.pem"), "wb") as f:
        f.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                  serialization.NoEncryption()))
    with open(os.path.join(out_dir, "cert.pem"), "wb") as f:
        f.write(cert.public_bytes(serialization.Encoding.PEM))
    spki = key.public_key().public_bytes(serialization.Encoding.DER,
                                         serialization.PublicFormat.SubjectPublicKeyInfo)
    digest = base64.b64encode(hashlib.sha256(spki).digest()).decode()
    with open(os.path.join(out_dir, "spki.txt"), "w") as f:
        f.write(digest)
    print(digest)


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = dict(http.server.SimpleHTTPRequestHandler.extensions_map,
                          **{".wasm": "application/wasm", ".js": "text/javascript", ".json": "application/json"})

    def log_message(self, *args):
        pass


def serve(root, port, tls_dir):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(os.path.join(tls_dir, "cert.pem"), os.path.join(tls_dir, "key.pem"))
    httpd = http.server.ThreadingHTTPServer(("0.0.0.0", int(port)), functools.partial(Handler, directory=root))
    httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
    print("serving https on port", port, "from", root, flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    if len(sys.argv) >= 4 and sys.argv[1] == "gen":
        gen(sys.argv[2], sys.argv[3])
    elif len(sys.argv) >= 5 and sys.argv[1] == "serve":
        serve(sys.argv[2], sys.argv[3], sys.argv[4])
    else:
        raise SystemExit(__doc__)
