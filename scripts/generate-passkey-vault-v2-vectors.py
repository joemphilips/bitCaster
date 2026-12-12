#!/usr/bin/env python3
"""Generate the passkey vault v2 golden vectors (ADR-058).

This is an independent implementation of the passkey keys, the wrap document,
and the vault document. It does not use the SDK. The SDK tests check that the
SDK gives the same bytes.

Requirements: Python 3.11 or later and the `cryptography` package.

Usage:
  scripts/generate-passkey-vault-v2-vectors.py --write
  scripts/generate-passkey-vault-v2-vectors.py --check

After --write, format the fixture with prettier. --check compares the JSON
values, so the formatting does not matter.

A refused document is a recipe, so that the fixture stays small: the test
seals `plaintext`, padded with zeros to `plaintextBytes`, under `header`,
`nonce`, `encryptionKey`, and `associatedData`. It cuts the result to
`documentBytes` when that is shorter, and compares its SHA-256 with
`documentSha256` before the SDK reads it.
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
    / "bitcaster-client-sdk/test/fixtures/passkey-vault-v2.json"
)

N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
PRF_DOMAIN = b"bitcaster/passkey/v2"
VAULT_DOMAIN = b"bitcaster/passkey-vault/v2"
WRAP_HEADER = b"BCPKWRP\x01\x01"
VAULT_HEADER = b"BCPKVLT\x01\x01"
INDEX_HEADER = b"CASHURI\x01\x01"
RELEASE8_HEADER = b"BCVAULT\x01\x01"
SMALL = 4096
LARGE = 8192

# Fixed test values only. None of them is a key of a real user.
PRF_A = bytes(range(32))
PRF_B = bytes(range(0x80, 0xA0))
VAULT_KEY_A = hashlib.sha256(b"passkey vault key a").digest()
VAULT_KEY_B = bytes(range(0x40, 0x60))
NOSTR_KEY = hashlib.sha256(b"nostr secret key").digest()
ENTROPY_12_WORDS = bytes(range(16))
ENTROPY_24_WORDS = hashlib.sha256(b"bip39 entropy").digest()
CREDENTIAL_A = bytes(range(0x10, 0x20))
CREDENTIAL_B = hashlib.sha256(b"credential b").digest()
NONCE = bytes.fromhex("0102030405060708090a0b0c")
DAY = 20799  # 2026-12-12, in UTC days since 1970-01-01
TIME = DAY * 86400
LABEL_A = "bitCaster npub1qy3x…7k2m w 1a2b3c 2026-12-12"
LABEL_B = "bitCaster npub1qy3x…7k2m w 9f8e7d 2026-12-13"
REALM = "bitcaster-local"


def large_credential(seed):
    # The largest credential id that WebAuthn permits: 1,023 bytes.
    return bytes((index * 31 + seed) % 256 for index in range(1023))


# Keys.
def expand(ikm, salt, realm, label):
    encoded = realm.encode()
    info = bytes([len(encoded)]) + encoded + label
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=salt, info=info).derive(ikm)


def locator(material):
    scalar = int.from_bytes(material, "big") % N
    assert scalar != 0
    public = ec.derive_private_key(scalar, ec.SECP256K1()).public_key().public_numbers().x
    return scalar.to_bytes(32, "big"), public.to_bytes(32, "big")


def wrap_keys(prf, realm):
    secret, public = locator(expand(prf, PRF_DOMAIN, realm, b"wrap-locator"))
    return expand(prf, PRF_DOMAIN, realm, b"wrap-key"), secret, public


def vault_keys(vault_key, realm):
    secret, public = locator(expand(vault_key, VAULT_DOMAIN, realm, b"vault-locator"))
    return expand(vault_key, VAULT_DOMAIN, realm, b"vault-key"), secret, public


def associated_data(header, realm, public):
    encoded = realm.encode()
    return header + bytes([len(encoded)]) + encoded + public


# Deterministic CBOR (RFC 8949, section 4.2.1) for the types of the documents.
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


def cbor_bool(value):
    return b"\xf5" if value else b"\xf4"


def raw_map(pairs):
    return cbor_head(5, len(pairs)) + b"".join(cbor_text(key) + value for key, value in pairs)


def sorted_map(pairs):
    # Deterministic CBOR sorts map keys bytewise by their encodings.
    return raw_map(sorted(pairs, key=lambda pair: cbor_text(pair[0])))


def passkey_entry(credential, label, day, backup_eligible):
    return (
        cbor_head(4, 4)
        + cbor_bytes(credential)
        + cbor_text(label)
        + cbor_uint(day)
        + cbor_bool(backup_eligible)
    )


def passkey_list(entries):
    return cbor_head(4, len(entries)) + b"".join(passkey_entry(*entry) for entry in entries)


def wrap_map(version, vault_key, v=1, extra=()):
    return sorted_map([("v", cbor_uint(v)), ("ver", cbor_uint(version)), ("vaultKey", cbor_bytes(vault_key)), *extra])


ONE_PASSKEY = [(CREDENTIAL_A, LABEL_A, DAY, True)]


def vault_map(version, nostr_key, entropy, passkeys=ONE_PASSKEY, written=TIME, v=1, extra=()):
    pairs = [
        ("v", cbor_uint(v)),
        ("ver", cbor_uint(version)),
        ("written", cbor_uint(written)),
        ("passkeys", passkey_list(passkeys)),
        *extra,
    ]
    if nostr_key is not None:
        pairs.append(("nsec", cbor_bytes(nostr_key)))
    if entropy is not None:
        pairs.append(("entropy", cbor_bytes(entropy)))
    return sorted_map(pairs)


def padded_size(length):
    size = SMALL
    while size < length:
        size *= 2
    return size


def seal(key, header, aad, plaintext, size, nonce=NONCE):
    padded = plaintext + bytes(size - len(plaintext))
    return header + nonce + ChaCha20Poly1305(key).encrypt(nonce, padded, aad)


# Golden vectors.
def wrap_key_vector(prf, realm):
    wrapping, secret, public = wrap_keys(prf, realm)
    return {
        "prfOutput": prf.hex(),
        "realm": realm,
        "prfInput": (PRF_DOMAIN + b"/prf/" + realm.encode()).hex(),
        "wrappingKey": wrapping.hex(),
        "locatorSecretKey": secret.hex(),
        "locatorPublicKey": public.hex(),
    }


def vault_key_vector(vault_key, realm):
    encryption, secret, public = vault_keys(vault_key, realm)
    return {
        "vaultKey": vault_key.hex(),
        "realm": realm,
        "encryptionKey": encryption.hex(),
        "locatorSecretKey": secret.hex(),
        "locatorPublicKey": public.hex(),
    }


def wrap_document_vector(name, prf, realm, version, vault_key, nonce):
    wrapping, _, public = wrap_keys(prf, realm)
    cbor = wrap_map(version, vault_key)
    aad = associated_data(WRAP_HEADER, realm, public)
    return {
        "name": name,
        "prfOutput": prf.hex(),
        "realm": realm,
        "writtenVersion": version,
        "nonce": nonce.hex(),
        "vaultKey": vault_key.hex(),
        "associatedData": aad.hex(),
        "cbor": cbor.hex(),
        "document": seal(wrapping, WRAP_HEADER, aad, cbor, padded_size(len(cbor)), nonce).hex(),
    }


def vault_document_vector(name, vault_key, realm, version, nostr_key, entropy, written, passkeys, nonce):
    encryption, _, public = vault_keys(vault_key, realm)
    cbor = vault_map(version, nostr_key, entropy, passkeys, written)
    aad = associated_data(VAULT_HEADER, realm, public)
    size = padded_size(len(cbor))
    return {
        "name": name,
        "vaultKey": vault_key.hex(),
        "realm": realm,
        "writtenVersion": version,
        "nonce": nonce.hex(),
        "nostrSecretKey": None if nostr_key is None else nostr_key.hex(),
        "recoveryEntropy": None if entropy is None else entropy.hex(),
        "writtenAtSeconds": written,
        "passkeys": [
            {"credentialId": credential.hex(), "label": label, "day": day, "backupEligible": eligible}
            for credential, label, day, eligible in passkeys
        ],
        "associatedData": aad.hex(),
        "cbor": cbor.hex(),
        "plaintextBytes": size,
        "document": seal(encryption, VAULT_HEADER, aad, cbor, size, nonce).hex(),
    }


def release8_vault():
    """A release 8 vault document (ADR-055 v1): its magic, domain, and fields."""
    domain = b"bitcaster/passkey-vault/v1"
    _, public = locator(expand(PRF_A, domain, REALM, b"locator"))
    kek = expand(PRF_A, domain, REALM, b"kek")
    cbor = sorted_map([("v", cbor_uint(1)), ("ver", cbor_uint(1)), ("time", cbor_uint(TIME)), ("nsec", cbor_bytes(NOSTR_KEY))])
    return {"encryptionKey": kek, "header": RELEASE8_HEADER, "aad": associated_data(RELEASE8_HEADER, REALM, public), "plaintext": cbor}


def refused(name, reason, store_version, plaintext, key, header, aad, size=SMALL, nonce=NONCE, cut=0, keep=None):
    document = seal(key, header, aad, plaintext, size, nonce)
    document = document[: len(document) - cut] if keep is None else document[:keep]
    return {
        "name": name,
        "reason": reason,
        "storeVersion": store_version,
        "header": header.hex(),
        "nonce": nonce.hex(),
        "encryptionKey": key.hex(),
        "associatedData": aad.hex(),
        "plaintext": plaintext.hex(),
        "plaintextBytes": size,
        "documentBytes": len(document),
        "documentSha256": hashlib.sha256(document).hexdigest(),
    }


def common_refusals(header, key, aad, good, other_magic, realm_aad, other_key):
    """The envelope refusals that both documents share."""
    release8 = release8_vault()
    magic = header[:7]
    return [
        refused("a document one byte short", "size", 1, good, key, header, aad, cut=1),
        refused("a document shorter than the 9-byte header", "size", 1, good, key, header, aad, keep=8),
        refused("the other passkey document magic", "magic", 1, good, key, other_magic, aad),
        refused("the recovery index magic", "magic", 1, good, key, INDEX_HEADER, aad),
        refused(
            "a release 8 vault document",
            "magic",
            1,
            release8["plaintext"],
            release8["encryptionKey"],
            release8["header"],
            release8["aad"],
        ),
        refused("a newer envelope version", "unsupported-version", 1, good, key, magic + b"\x02\x01", aad),
        refused("an unknown cipher", "unsupported-cipher", 1, good, key, magic + b"\x01\x02", aad),
        refused("an all-zero nonce", "nonce", 1, good, key, header, aad, nonce=bytes(12)),
        refused("the key of another document", "authentication", 1, good, other_key, header, aad),
        refused("associated data of the header only", "authentication", 1, good, key, header, header),
        refused("associated data of another realm", "authentication", 1, good, key, header, realm_aad),
        refused("a document of another store version", "stored-version", 2, good, key, header, aad),
    ]


def plaintext_refusals(header, key, aad, cases):
    return [refused(name, reason, store_version, plaintext, key, header, aad, size=size) for name, reason, store_version, plaintext, size in cases]


def invalid_wraps():
    wrapping, _, public = wrap_keys(PRF_A, REALM)
    other_wrapping, _, _ = wrap_keys(PRF_B, REALM)
    aad = associated_data(WRAP_HEADER, REALM, public)
    realm_aad = associated_data(WRAP_HEADER, "bitcaster-staging", public)
    good = wrap_map(1, VAULT_KEY_A)
    one, version = ("v", cbor_uint(1)), ("ver", cbor_uint(1))
    vault_key = ("vaultKey", cbor_bytes(VAULT_KEY_A))
    nonzero_padding = bytearray(good + bytes(SMALL - len(good)))
    nonzero_padding[-1] = 1
    cases = [
        ("an 8,229-byte document, a vault size", "size", 1, good, LARGE),
        ("an unknown plaintext format version", "content", 1, wrap_map(1, VAULT_KEY_A, v=2), SMALL),
        ("an unknown field", "content", 1, wrap_map(1, VAULT_KEY_A, extra=[("note", cbor_text("x"))]), SMALL),
        ("a 31-byte vault key", "content", 1, wrap_map(1, VAULT_KEY_A[:31]), SMALL),
        ("a 33-byte vault key", "content", 1, wrap_map(1, VAULT_KEY_A + b"\x00"), SMALL),
        ("a vault key of zero", "content", 1, wrap_map(1, bytes(32)), SMALL),
        ("a text vault key", "content", 1, sorted_map([one, version, ("vaultKey", cbor_text("k" * 32))]), SMALL),
        ("a missing vault key", "content", 1, sorted_map([one, version]), SMALL),
        ("a missing v", "content", 1, sorted_map([version, vault_key]), SMALL),
        ("a missing ver", "content", 1, sorted_map([one, vault_key]), SMALL),
        ("a ver of 0 at store version 0", "content", 0, wrap_map(0, VAULT_KEY_A), SMALL),
        ("a duplicate ver key", "encoding", 1, raw_map([one, version, version, vault_key]), SMALL),
        ("map keys out of order", "encoding", 1, raw_map([version, one, vault_key]), SMALL),
        ("an integer with a longer argument than necessary", "encoding", 1, raw_map([one, ("ver", b"\x18\x01"), vault_key]), SMALL),
    ]
    refusals = common_refusals(WRAP_HEADER, wrapping, aad, good, VAULT_HEADER, realm_aad, other_wrapping)
    refusals += plaintext_refusals(WRAP_HEADER, wrapping, aad, cases)
    refusals.append(refused("a nonzero padding byte", "padding", 1, bytes(nonzero_padding), wrapping, WRAP_HEADER, aad))
    return {"prfOutput": PRF_A.hex(), "realm": REALM, "cases": refusals}


def invalid_vaults():
    encryption, _, public = vault_keys(VAULT_KEY_A, REALM)
    other_encryption, _, _ = vault_keys(VAULT_KEY_B, REALM)
    aad = associated_data(VAULT_HEADER, REALM, public)
    realm_aad = associated_data(VAULT_HEADER, "bitcaster-staging", public)
    good = vault_map(1, NOSTR_KEY, ENTROPY_12_WORDS)
    one, version, written = ("v", cbor_uint(1)), ("ver", cbor_uint(1)), ("written", cbor_uint(TIME))
    nsec, passkeys = ("nsec", cbor_bytes(NOSTR_KEY)), ("passkeys", passkey_list(ONE_PASSKEY))
    entry = passkey_entry(CREDENTIAL_A, LABEL_A, DAY, True)

    def with_passkeys(raw):
        return sorted_map([one, version, nsec, written, ("passkeys", raw)])

    def nostr_only(entries):
        return vault_map(1, NOSTR_KEY, None, entries)

    six = [(bytes([index]) * 16, LABEL_A, DAY, False) for index in range(6)]
    long_label = "é" * 65  # 65 characters, 130 UTF-8 bytes
    bad_label = cbor_head(4, 1) + cbor_head(4, 4) + cbor_bytes(CREDENTIAL_A) + b"\x62\xc3\x28" + cbor_uint(DAY) + cbor_bool(True)
    text_day = cbor_head(4, 1) + cbor_head(4, 4) + cbor_bytes(CREDENTIAL_A) + cbor_text(LABEL_A) + cbor_text("2026-12-12") + cbor_bool(True)
    integer_flag = cbor_head(4, 1) + cbor_head(4, 4) + cbor_bytes(CREDENTIAL_A) + cbor_text(LABEL_A) + cbor_uint(DAY) + cbor_uint(1)
    null_flag = cbor_head(4, 1) + cbor_head(4, 4) + cbor_bytes(CREDENTIAL_A) + cbor_text(LABEL_A) + cbor_uint(DAY) + b"\xf6"
    three_items = cbor_head(4, 1) + cbor_head(4, 3) + cbor_bytes(CREDENTIAL_A) + cbor_text(LABEL_A) + cbor_uint(DAY)
    five_items = cbor_head(4, 1) + cbor_head(4, 5) + cbor_bytes(CREDENTIAL_A) + cbor_text(LABEL_A) + cbor_uint(DAY) + cbor_bool(True) + cbor_text("x")
    indefinite = b"\x9f" + entry + b"\xff"
    nonzero_padding = bytearray(good + bytes(SMALL - len(good)))
    nonzero_padding[-1] = 1
    cases = [
        ("a 16,421-byte document, a size that the store permits", "size", 1, good, 16384),
        ("an unknown plaintext format version", "content", 1, vault_map(1, NOSTR_KEY, None, v=2), SMALL),
        ("an unknown field", "content", 1, vault_map(1, NOSTR_KEY, None, extra=[("note", cbor_text("x"))]), SMALL),
        ("a 31-byte Nostr secret key", "content", 1, vault_map(1, NOSTR_KEY[:31], None), SMALL),
        ("a Nostr secret key of zero", "content", 1, vault_map(1, bytes(32), None), SMALL),
        ("a Nostr secret key equal to the group order", "content", 1, vault_map(1, N.to_bytes(32, "big"), None), SMALL),
        ("a 24-byte entropy", "content", 1, vault_map(1, None, ENTROPY_24_WORDS[:24]), SMALL),
        ("no secret", "content", 1, vault_map(1, None, None), SMALL),
        ("a missing v", "content", 1, sorted_map([version, nsec, written, passkeys]), SMALL),
        ("a missing ver", "content", 1, sorted_map([one, nsec, written, passkeys]), SMALL),
        ("a missing write time", "content", 1, sorted_map([one, version, nsec, passkeys]), SMALL),
        ("a missing passkey list", "content", 1, sorted_map([one, version, nsec, written]), SMALL),
        ("a ver of 0 at store version 0", "content", 0, vault_map(0, NOSTR_KEY, None), SMALL),
        ("an empty passkey list", "content", 1, nostr_only([]), SMALL),
        ("six passkeys", "content", 1, nostr_only(six), SMALL),
        ("a repeated credential id", "content", 1, nostr_only([(CREDENTIAL_A, LABEL_A, DAY, True), (CREDENTIAL_A, LABEL_B, DAY, False)]), SMALL),
        ("a passkey entry of three items", "content", 1, with_passkeys(three_items), SMALL),
        ("a passkey entry of five items", "content", 1, with_passkeys(five_items), SMALL),
        ("an empty credential id", "content", 1, nostr_only([(b"", LABEL_A, DAY, True)]), SMALL),
        ("a 1,024-byte credential id", "content", 1, nostr_only([(bytes(1024), LABEL_A, DAY, True)]), SMALL),
        ("an empty label", "content", 1, nostr_only([(CREDENTIAL_A, "", DAY, True)]), SMALL),
        ("a 130-byte label of 65 characters", "content", 1, nostr_only([(CREDENTIAL_A, long_label, DAY, True)]), SMALL),
        ("a text day", "content", 1, with_passkeys(text_day), SMALL),
        ("an integer backup eligible flag", "content", 1, with_passkeys(integer_flag), SMALL),
        ("a null backup eligible flag", "content", 1, with_passkeys(null_flag), SMALL),
        ("a duplicate nsec key", "encoding", 1, raw_map([one, version, nsec, nsec, written, passkeys]), SMALL),
        ("map keys out of order", "encoding", 1, raw_map([one, version, written, nsec, passkeys]), SMALL),
        ("an integer with a longer argument than necessary", "encoding", 1, raw_map([one, ("ver", b"\x18\x01"), nsec, written, passkeys]), SMALL),
        ("a label that is not UTF-8", "encoding", 1, with_passkeys(bad_label), SMALL),
        ("an indefinite-length passkey list", "encoding", 1, with_passkeys(indefinite), SMALL),
        ("a vault that fits 4 KiB in an 8 KiB document", "padding", 1, good, LARGE),
    ]
    refusals = common_refusals(VAULT_HEADER, encryption, aad, good, WRAP_HEADER, realm_aad, other_encryption)
    refusals += plaintext_refusals(VAULT_HEADER, encryption, aad, cases)
    refusals.append(refused("a nonzero padding byte", "padding", 1, bytes(nonzero_padding), encryption, VAULT_HEADER, aad))
    return {"vaultKey": VAULT_KEY_A.hex(), "realm": REALM, "cases": refusals}


def build():
    assert 0 < int.from_bytes(NOSTR_KEY, "big") < N
    large = [(large_credential(seed), "é" * 64, DAY + seed, seed % 2 == 0) for seed in range(5)]
    return {
        "description": (
            "ADR-058 passkey wrap and vault v2 golden vectors. "
            "scripts/generate-passkey-vault-v2-vectors.py produces them with an "
            "independent implementation. A null secret is absent from the vault. "
            "Each invalid case is a recipe that the reader refuses with the given reason."
        ),
        "wrapKeys": [
            wrap_key_vector(PRF_A, "bitcaster-production"),
            wrap_key_vector(PRF_A, "bitcaster-staging"),
            wrap_key_vector(PRF_A, "bitcaster-local"),
            wrap_key_vector(PRF_B, "bitcaster-local"),
        ],
        "vaultKeys": [
            vault_key_vector(VAULT_KEY_A, "bitcaster-production"),
            vault_key_vector(VAULT_KEY_A, "bitcaster-staging"),
            vault_key_vector(VAULT_KEY_A, "bitcaster-local"),
            vault_key_vector(VAULT_KEY_B, "bitcaster-local"),
            # The same 32 bytes as a PRF output above give unrelated keys.
            vault_key_vector(PRF_A, "bitcaster-local"),
        ],
        "wrapDocuments": [
            wrap_document_vector("a first wrap", PRF_A, "bitcaster-production", 1, VAULT_KEY_A, NONCE),
            wrap_document_vector(
                "a rewrap with another vault key", PRF_B, "bitcaster-staging", 3, VAULT_KEY_B, bytes.fromhex("ffffffffffffffffffffffff")
            ),
            wrap_document_vector(
                "the largest version", PRF_A, "bitcaster-local", 2**53 - 1, VAULT_KEY_A, bytes.fromhex("a0a1a2a3a4a5a6a7a8a9aaab")
            ),
        ],
        "vaultDocuments": [
            vault_document_vector(
                "a Nostr key and a 12-word phrase with one passkey",
                VAULT_KEY_A, "bitcaster-production", 1, NOSTR_KEY, ENTROPY_12_WORDS, TIME, ONE_PASSKEY, NONCE,
            ),
            vault_document_vector(
                "a 24-word phrase only with a device-bound second passkey",
                VAULT_KEY_A, "bitcaster-staging", 7, None, ENTROPY_24_WORDS, 0,
                [(CREDENTIAL_A, LABEL_A, DAY, True), (CREDENTIAL_B, LABEL_B, DAY + 1, False)],
                bytes.fromhex("ffffffffffffffffffffffff"),
            ),
            vault_document_vector(
                "a Nostr key only with the largest version, time, and day",
                VAULT_KEY_B, "bitcaster-local", 2**53 - 1, NOSTR_KEY, None, 2**53 - 1,
                [(CREDENTIAL_B, "b", 2**53 - 1, False)],
                bytes.fromhex("a0a1a2a3a4a5a6a7a8a9aaab"),
            ),
            vault_document_vector(
                "five passkeys with the largest credential ids and labels",
                VAULT_KEY_B, "bitcaster-local", 2, NOSTR_KEY, ENTROPY_24_WORDS, TIME, large, NONCE,
            ),
        ],
        "invalidWrapDocuments": invalid_wraps(),
        "invalidVaultDocuments": invalid_vaults(),
    }


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ("--write", "--check"):
        sys.exit(__doc__)
    vectors = build()
    if sys.argv[1] == "--write":
        OUTPUT.write_text(json.dumps(vectors, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        return
    if json.loads(OUTPUT.read_text(encoding="utf-8")) != vectors:
        sys.exit(f"{OUTPUT} is not current")


if __name__ == "__main__":
    main()
