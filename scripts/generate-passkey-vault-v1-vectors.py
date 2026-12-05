#!/usr/bin/env python3
"""Generate the passkey vault v1 golden vectors (ADR-055).

This is an independent implementation of the vault keys and the vault
document. It does not use the SDK. The SDK tests check that the SDK gives the
same bytes.

Requirements: Python 3.11 or later and the `cryptography` package.

Usage:
  scripts/generate-passkey-vault-v1-vectors.py --write
  scripts/generate-passkey-vault-v1-vectors.py --check

After --write, format the fixture with prettier. --check compares the JSON
values, so the formatting does not matter.
"""

import hashlib
import json
import pathlib
import sys

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

OUTPUT = (
    pathlib.Path(__file__).resolve().parent.parent
    / "bitcaster-client-sdk/test/fixtures/passkey-vault-v1.json"
)

N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
DOMAIN = b"bitcaster/passkey-vault/v1"
MAGIC = b"BCVAULT"
HEADER = MAGIC + bytes([0x01, 0x01])
PLAINTEXT_BYTES = 4096
PRF_A = bytes(range(32))
PRF_B = bytes(range(0x80, 0xA0))
NOSTR_KEY = hashlib.sha256(b"nostr secret key").digest()
ENTROPY_12_WORDS = bytes(range(16))
ENTROPY_24_WORDS = hashlib.sha256(b"bip39 entropy").digest()
NONCE = bytes.fromhex("0102030405060708090a0b0c")
TIME = 1796428800  # 2026-12-05T00:00:00Z
INVALID_REALM = "bitcaster-local"


def derive_keys(prf, realm):
    encoded = realm.encode()

    def expand(label):
        info = bytes([len(encoded)]) + encoded + label
        return HKDF(algorithm=hashes.SHA256(), length=32, salt=DOMAIN, info=info).derive(prf)

    scalar = int.from_bytes(expand(b"locator"), "big") % N
    assert scalar != 0
    public = ec.derive_private_key(scalar, ec.SECP256K1()).public_key().public_numbers().x
    return expand(b"kek"), scalar, public.to_bytes(32, "big")


def associated_data(realm, public, header=HEADER):
    encoded = realm.encode()
    return header + bytes([len(encoded)]) + encoded + public


# Deterministic CBOR (RFC 8949, section 4.2.1) for the types of the vault.
def cbor_head(major, value):
    if value < 24:
        return bytes([major << 5 | value])
    for additional, size in ((24, 1), (25, 2), (26, 4), (27, 8)):
        if value < 1 << (8 * size):
            return bytes([major << 5 | additional]) + value.to_bytes(size, "big")
    raise ValueError("CBOR argument too large")


def cbor_uint(value):
    return cbor_head(0, value)


def cbor_bytes(value):
    return cbor_head(2, len(value)) + value


def cbor_text(value):
    return cbor_head(3, len(value.encode())) + value.encode()


def raw_map(pairs):
    return cbor_head(5, len(pairs)) + b"".join(cbor_text(key) + value for key, value in pairs)


def vault_map(version, nostr_key, entropy, time=TIME, v=1, extra=()):
    pairs = [("v", cbor_uint(v)), ("ver", cbor_uint(version)), ("time", cbor_uint(time)), *extra]
    if nostr_key is not None:
        pairs.append(("nsec", cbor_bytes(nostr_key)))
    if entropy is not None:
        pairs.append(("entropy", cbor_bytes(entropy)))
    return sorted_map(pairs)


def sorted_map(pairs):
    # Deterministic CBOR sorts map keys bytewise by their encodings.
    return raw_map(sorted(pairs, key=lambda pair: cbor_text(pair[0])))


def pad(cbor, size=PLAINTEXT_BYTES):
    return cbor + bytes(size - len(cbor))


def seal(prf, realm, plaintext, nonce=NONCE, header=HEADER, aad=None):
    kek, _, public = derive_keys(prf, realm)
    aad = associated_data(realm, public, header) if aad is None else aad
    return header + nonce + ChaCha20Poly1305(kek).encrypt(nonce, plaintext, aad)


def key_vector(prf, realm):
    kek, scalar, public = derive_keys(prf, realm)
    return {
        "prfOutput": prf.hex(),
        "realm": realm,
        "prfInput": (DOMAIN + b"/prf/" + realm.encode()).hex(),
        "kek": kek.hex(),
        "locatorSecretKey": scalar.to_bytes(32, "big").hex(),
        "locatorPublicKey": public.hex(),
    }


def document_vector(name, prf, realm, version, nostr_key, entropy, time, nonce):
    _, _, public = derive_keys(prf, realm)
    cbor = vault_map(version, nostr_key, entropy, time)
    return {
        "name": name,
        "prfOutput": prf.hex(),
        "realm": realm,
        "writtenVersion": version,
        "nonce": nonce.hex(),
        "nostrSecretKey": None if nostr_key is None else nostr_key.hex(),
        "recoveryEntropy": None if entropy is None else entropy.hex(),
        "writtenAtSeconds": time,
        "associatedData": associated_data(realm, public).hex(),
        "cbor": cbor.hex(),
        "document": seal(prf, realm, pad(cbor), nonce).hex(),
    }


def invalid_documents():
    """Documents that the reader refuses, with the reason that the SDK reports."""
    realm = INVALID_REALM
    good = vault_map(1, NOSTR_KEY, ENTROPY_12_WORDS)
    good_document = seal(PRF_A, realm, pad(good))
    long_argument = vault_map(1, NOSTR_KEY, None).replace(cbor_text("ver") + b"\x01", cbor_text("ver") + b"\x18\x01", 1)
    out_of_order = raw_map([("ver", cbor_uint(1)), ("v", cbor_uint(1)), ("time", cbor_uint(TIME)), ("nsec", cbor_bytes(NOSTR_KEY))])
    one, nsec, time = ("v", cbor_uint(1)), ("nsec", cbor_bytes(NOSTR_KEY)), ("time", cbor_uint(TIME))
    version = ("ver", cbor_uint(1))
    nonzero_padding = bytearray(pad(good))
    nonzero_padding[-1] = 1
    cases = [
        ("a 4,132-byte document", good_document[:-1], 1, "size"),
        ("an 8,229-byte document, a size that the store permits", seal(PRF_A, realm, pad(good, 8192)), 1, "size"),
        ("the recovery index magic", seal(PRF_A, realm, pad(good), header=b"CASHURI\x01\x01"), 1, "magic"),
        ("a newer envelope version", seal(PRF_A, realm, pad(good), header=MAGIC + b"\x02\x01"), 1, "unsupported-version"),
        ("an unknown cipher", seal(PRF_A, realm, pad(good), header=MAGIC + b"\x01\x02"), 1, "unsupported-cipher"),
        ("an all-zero nonce", seal(PRF_A, realm, pad(good), nonce=bytes(12)), 1, "nonce"),
        ("the key of another passkey", seal(PRF_B, realm, pad(good)), 1, "authentication"),
        ("associated data of the header only", seal(PRF_A, realm, pad(good), aad=HEADER), 1, "authentication"),
        ("a document of another store version", good_document, 2, "stored-version"),
        ("an unknown plaintext format version", seal(PRF_A, realm, pad(vault_map(1, NOSTR_KEY, None, v=2))), 1, "content"),
        ("an unknown field", seal(PRF_A, realm, pad(vault_map(1, NOSTR_KEY, None, extra=[("note", cbor_text("x"))]))), 1, "content"),
        ("a 31-byte Nostr secret key", seal(PRF_A, realm, pad(vault_map(1, NOSTR_KEY[:31], None))), 1, "content"),
        ("a Nostr secret key of zero", seal(PRF_A, realm, pad(vault_map(1, bytes(32), None))), 1, "content"),
        ("a 24-byte entropy", seal(PRF_A, realm, pad(vault_map(1, None, ENTROPY_24_WORDS[:24]))), 1, "content"),
        ("no secret", seal(PRF_A, realm, pad(vault_map(1, None, None))), 1, "content"),
        ("a missing time", seal(PRF_A, realm, pad(sorted_map([one, version, nsec]))), 1, "content"),
        ("a missing ver", seal(PRF_A, realm, pad(sorted_map([one, nsec, time]))), 1, "content"),
        ("a ver of 0 at store version 0", seal(PRF_A, realm, pad(vault_map(0, NOSTR_KEY, None))), 0, "content"),
        ("a text nsec", seal(PRF_A, realm, pad(sorted_map([one, version, ("nsec", cbor_text("x" * 32)), time]))), 1, "content"),
        ("a duplicate nsec key", seal(PRF_A, realm, pad(raw_map([one, version, nsec, nsec, time]))), 1, "encoding"),
        ("an integer with a longer argument than necessary", seal(PRF_A, realm, pad(long_argument)), 1, "encoding"),
        ("map keys out of order", seal(PRF_A, realm, pad(out_of_order)), 1, "encoding"),
        ("a nonzero padding byte", seal(PRF_A, realm, bytes(nonzero_padding)), 1, "padding"),
    ]
    return {
        "prfOutput": PRF_A.hex(),
        "realm": realm,
        "cases": [
            {"name": name, "storeVersion": version, "document": document.hex(), "reason": reason}
            for name, document, version, reason in cases
        ],
    }


def build():
    assert 0 < int.from_bytes(NOSTR_KEY, "big") < N
    return {
        "description": (
            "ADR-055 passkey vault v1 golden vectors. "
            "scripts/generate-passkey-vault-v1-vectors.py produces them with an "
            "independent implementation. A null secret is absent from the vault. "
            "invalidDocuments are refused with the given reason."
        ),
        "keys": [
            key_vector(PRF_A, "bitcaster-production"),
            key_vector(PRF_A, "bitcaster-staging"),
            key_vector(PRF_A, "bitcaster-local"),
            key_vector(PRF_B, "bitcaster-local"),
        ],
        "documents": [
            document_vector(
                "a Nostr key and a 12-word phrase",
                PRF_A, "bitcaster-production", 1, NOSTR_KEY, ENTROPY_12_WORDS, TIME, NONCE,
            ),
            document_vector(
                "a 24-word phrase only",
                PRF_A, "bitcaster-staging", 7, None, ENTROPY_24_WORDS, 0, bytes.fromhex("ffffffffffffffffffffffff"),
            ),
            document_vector(
                "a Nostr key only, with the largest version and time",
                PRF_B, "bitcaster-local", 2**53 - 1, NOSTR_KEY, None, 2**53 - 1, bytes.fromhex("a0a1a2a3a4a5a6a7a8a9aaab"),
            ),
        ],
        "invalidDocuments": invalid_documents(),
    }


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ("--write", "--check"):
        sys.exit(__doc__)
    vectors = build()
    if sys.argv[1] == "--write":
        OUTPUT.write_text(json.dumps(vectors, indent=2) + "\n")
        return
    if json.loads(OUTPUT.read_text()) != vectors:
        sys.exit(f"{OUTPUT} is not current")


if __name__ == "__main__":
    main()
