"""Sign a release .app with GitHub Secrets, or verify an existing signed .app."""
import argparse
import base64
import io
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import tempfile
import time
import zipfile

PROJECT = Path(__file__).resolve().parents[1]
PREFIX = "OHOS_RELEASE_"


def require(ok, message):
    if not ok:
        if os.getenv("GITHUB_ACTIONS"):
            print(f"::error::{message}")
        raise SystemExit(message)


def check_bundle(path):
    app = json.loads((PROJECT / "AppScope/app.json5").read_text(encoding="utf-8"))["app"]
    with zipfile.ZipFile(path) as bundle:
        summary = json.loads(bundle.read("pack.info"))["summary"]["app"]
        require(summary["bundleName"] == app["bundleName"] and
                summary["version"] == {"name": app["versionName"], "code": app["versionCode"]},
                "Unexpected APP bundle name or version")
        with zipfile.ZipFile(io.BytesIO(bundle.read("entry-default.hap"))) as hap:
            entry = json.loads(hap.read("module.json"))["app"]
            require(entry["bundleName"] == app["bundleName"] and entry["debug"] is False,
                    "Expected the LogLume release entry module")
            require(hap.read("resources/rawfile/harmony.html") and hap.read("ets/modules.abc"),
                    "Missing Harmony frontend or ArkTS bytecode")
    return app


def run_tool(jar, task, *args):
    # The SDK logs certificate metadata. Keep its output and command line private.
    env = {k: v for k, v in os.environ.items() if not k.startswith(PREFIX)}
    result = subprocess.run(["java", "-jar", jar, task, *args], env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    require(result.returncode == 0, f"SDK {task} failed. Check the release certificate, profile, keystore, alias and passwords.")


def reissued_chain(chain, leaf, work):
    """Accept a reissued leaf only for the same identity and verified CA chain."""
    # AppGallery exports the root, intermediate and release certificate in order.
    require(len(chain) == 3, "Expected the AppGallery certificate chain")
    root, issuer = work / "root.pem", work / "issuer.pem"
    root.write_text(chain[0] + "\n", encoding="ascii")
    issuer.write_text(chain[1] + "\n", encoding="ascii")
    env = {k: v for k, v in os.environ.items() if not k.startswith(PREFIX)}

    def openssl(pem, *args):
        result = subprocess.run(["openssl", *args], env=env, input=pem.encode("ascii"),
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        require(result.returncode == 0, "Release certificate chain validation failed")
        return result.stdout

    def identity(pem):
        openssl(pem, "verify", "-trusted", root, "-untrusted", issuer)
        return openssl(pem, "x509", "-noout", "-pubkey", "-issuer", "-subject", "-nameopt", "RFC2253")

    replacement = ssl.DER_cert_to_PEM_cert(leaf)
    require(identity(chain[2] + "\n") == identity(replacement),
            "Release profile and certificate use different identities or keys")
    print("Using the reissued certificate from the verified AppGallery profile")
    return [chain[0], chain[1], replacement.strip()]


def check_profile(jar, profile, certs, app, work, *, prepare=False):
    report = work / "verified.json"
    run_tool(jar, "verify-profile", "-inFile", profile, "-outFile", report)
    result = json.loads(report.read_text(encoding="utf-8"))
    require(result["verifiedPassed"], "The SDK rejected the signed profile")
    data = result["content"]
    info = data["bundle-info"]
    require(data["type"] == "release" and data["app-distribution-type"] == "app_gallery",
            "Use an AppGallery release profile")
    require(info["bundle-name"] == app["bundleName"], "The profile bundle name does not match AppScope")
    require(data["validity"]["not-before"] <= time.time() < data["validity"]["not-after"],
            "Release profile is not currently valid")
    chain = re.findall(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----",
                       certs.read_text(encoding="utf-8"), re.S)
    leaf = ssl.PEM_cert_to_DER_cert(info["distribution-certificate"].strip())
    if prepare and leaf not in [ssl.PEM_cert_to_DER_cert(c) for c in chain]:
        chain = reissued_chain(chain, leaf, work)
        certs.write_text("\n".join(chain) + "\n", encoding="ascii")
    require(leaf in [ssl.PEM_cert_to_DER_cert(c) for c in chain],
            "The certificate does not match the distribution certificate in the profile")


def sign(jar, source, target, app, work):
    keys = ("STORE_B64", "PROFILE_B64", "CERT_B64", "STORE_PASSWORD", "KEY_ALIAS", "KEY_PASSWORD")
    missing = [PREFIX + k for k in keys if not os.getenv(PREFIX + k)]
    require(not missing, "Missing release secrets: " + ", ".join(missing))
    for name, filename in (("STORE", "store.p12"), ("PROFILE", "release.p7b"), ("CERT", "release.cer")):
        value = os.environ[PREFIX + name + "_B64"]
        (work / filename).write_bytes(base64.b64decode("".join(value.split()), validate=True))
    profile, certs = work / "release.p7b", work / "release.cer"
    check_profile(jar, profile, certs, app, work, prepare=True)
    run_tool(jar, "sign-app", "-mode", "localSign",
             "-keystoreFile", work / "store.p12", "-keystorePwd", os.environ[PREFIX + "STORE_PASSWORD"],
             "-keyAlias", os.environ[PREFIX + "KEY_ALIAS"], "-keyPwd", os.environ[PREFIX + "KEY_PASSWORD"],
             "-signAlg", os.getenv(PREFIX + "SIGN_ALG") or "SHA256withECDSA",
             "-appCertFile", certs, "-profileFile", profile, "-inFile", source, "-outFile", target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("jar", type=Path)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path, nargs="?", help="Omit to verify only")
    args = parser.parse_args()
    app = check_bundle(args.source)
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        signed = args.source
        if args.output:
            require(not args.output.exists(), "Refusing to overwrite an existing APP")
            signed = work / "signed.app"
            sign(args.jar, args.source, signed, app, work)
            check_bundle(signed)
        profile, certs = work / "embedded.p7b", work / "embedded.cer"
        run_tool(args.jar, "verify-app", "-inFile", signed, "-outCertChain", certs, "-outProfile", profile)
        check_profile(args.jar, profile, certs, app, work)
        if args.output:
            require(profile.read_bytes() == (work / "release.p7b").read_bytes(), "Signed profile changed")
            args.output.write_bytes(signed.read_bytes())
    print(f"Verified AppGallery APP {app['bundleName']} {app['versionName']} ({app['versionCode']})")


if __name__ == "__main__":
    main()
