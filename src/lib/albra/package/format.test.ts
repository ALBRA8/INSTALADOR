/**
 * ALBRA — Tests del sistema de paquetes (package/format.ts): verificación
 * completa de verifyPackage.
 *
 * INTEGRIDAD (sha256 por archivo → payloadHash → packageHash) y
 * AUTENTICIDAD (firma) son capas separadas: cada test viola UNA capa y
 * espera el código de rechazo exacto. La firma hmac-dev se valida contra
 * la master key real del entorno temporal (ALBRA_HOME aislado).
 */
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";

// ALBRA_HOME aislado antes de tocar el sistema de paquetes (si env.ts aún
// no fue cargado por otro test file, PATHS nace aquí; si ya estaba cargado,
// estos tests no dependen de PATHS: trabajan solo en memoria).
const albraHome = await fsp.mkdtemp(path.join(os.tmpdir(), "albra-format-test-"));
process.env.ALBRA_HOME = albraHome;

import type { AlbraPackage } from "@/lib/albra/package/format";

const format = await import("@/lib/albra/package/format");
const signing = await import("@/lib/albra/core/signing");

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf-8").digest("hex");
}

const CONTENT = "console.log('ALBRA package');\n";

function validPackage(): AlbraPackage {
  return format.buildPackage(
    {
      manifest: {
        packageId: "fmt-product",
        version: "2.3.4",
        channel: "stable",
        displayName: "Producto de formato",
        createdAt: new Date().toISOString(),
        metadata: {},
      },
      contract: { configuration: { fields: [] }, providers: { providers: [] } },
      payload: {
        application: [{ path: "app/main.js", sha256: sha256(CONTENT), content: CONTENT, encoding: "utf8" }],
        seeds: {},
        migrations: [],
        deployment: { adapter: "process", installStrategy: "files" },
      },
    },
    { signer: "hmac-dev" },
  );
}

function clone(pkg: AlbraPackage): AlbraPackage {
  return JSON.parse(JSON.stringify(pkg)) as AlbraPackage;
}

describe("verifyPackage — paquetes válidos", () => {
  test("paquete íntegro firmado en modo DEV → valid:true trustLevel DEV_LOCAL", () => {
    const res = format.verifyPackage(validPackage());
    expect(res.valid).toBe(true);
    if (!res.valid) return;
    expect(res.trustLevel).toBe("DEV_LOCAL");
    expect(res.reason).toBe("DEV_LOCAL_SIGNATURE");
    expect(res.packageId).toBe("fmt-product");
    expect(res.version).toBe("2.3.4");
  });
});

describe("verifyPackage — rechazo por INTEGRIDAD (hash)", () => {
  test("contenido de archivo alterado → FILE_CHECKSUM_MISMATCH", () => {
    const pkg = clone(validPackage());
    (pkg.payload.application[0] as { content: string }).content = "rm -rf /; // tampered";
    const res = format.verifyPackage(pkg);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.reason).toBe("FILE_CHECKSUM_MISMATCH: app/main.js");
    expect(res.reasons).toContain("FILE_CHECKSUM_MISMATCH");
  });

  test("sha256 de archivo recalculado pero payloadHash desfasado → PAYLOAD_HASH_MISMATCH", () => {
    const pkg = clone(validPackage());
    const tampered = "console.log('payload changed');";
    (pkg.payload.application[0] as { content: string; sha256: string }).content = tampered;
    (pkg.payload.application[0] as { content: string; sha256: string }).sha256 = sha256(tampered);
    const res = format.verifyPackage(pkg);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.reason).toBe("PAYLOAD_HASH_MISMATCH");
  });

  test("payloadHash recalculado pero packageHash desfasado → PACKAGE_HASH_MISMATCH", () => {
    const pkg = clone(validPackage());
    const tampered = "console.log('hash changed');";
    const app = pkg.payload.application[0] as { content: string; sha256: string };
    app.content = tampered;
    app.sha256 = sha256(tampered);
    (pkg.integrity as { payloadHash: string }).payloadHash = sha256(JSON.stringify(pkg.payload));
    const res = format.verifyPackage(pkg);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.reason).toBe("PACKAGE_HASH_MISMATCH");
  });

  test("path de payload con traversal → PATH_UNSAFE", () => {
    const pkg = clone(validPackage());
    (pkg.payload.application[0] as { path: string }).path = "../../etc/evil.txt";
    const res = format.verifyPackage(pkg);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.reasons).toContain("PATH_UNSAFE");
  });

  test("formato desconocido → PACKAGE_FORMAT_UNKNOWN", () => {
    const pkg = validPackage();
    (pkg as { format: string }).format = "OTHER-PACKAGE";
    const res = format.verifyPackage(pkg);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.reason).toBe("PACKAGE_FORMAT_UNKNOWN");
  });
});

describe("verifyPackage — rechazo por AUTENTICIDAD (firma HMAC)", () => {
  test("firma ausente → SIGNATURE_INVALID", () => {
    const pkg = clone(validPackage());
    (pkg as { signature?: unknown }).signature = undefined;
    const res = format.verifyPackage(pkg);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.reason).toBe("SIGNATURE_INVALID");
  });

  test("valor de firma aleatorio → SIGNATURE_INVALID", () => {
    const pkg = clone(validPackage());
    (pkg.signature as { value: string }).value = crypto.randomBytes(64).toString("base64");
    const res = format.verifyPackage(pkg);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.reason).toBe("SIGNATURE_INVALID");
  });

  test("HMAC calculado sobre OTRO packageHash → SIGNATURE_INVALID (no acepta firma reciclada)", () => {
    const pkg = clone(validPackage());
    (pkg.signature as { value: string }).value = signing.signPackageHashHmacDev("f".repeat(64));
    const res = format.verifyPackage(pkg);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.reason).toBe("SIGNATURE_INVALID");
  });

  test("HMAC con master key DISTINTA → SIGNATURE_INVALID (paquete de otra bóveda)", () => {
    const pkg = clone(validPackage());
    const foreignKey = crypto.randomBytes(32).toString("hex");
    const foreignSig = crypto.createHmac("sha256", foreignKey).update(pkg.integrity.packageHash, "utf-8").digest("base64");
    (pkg.signature as { value: string }).value = foreignSig;
    const res = format.verifyPackage(pkg);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.reason).toBe("SIGNATURE_INVALID");
  });
});

describe("verifyPackage — firma legacy (HMAC-SHA256 sin alg)", () => {
  test("legacy HMAC correcto sobre el packageHash → valid DEV_LOCAL", () => {
    const pkg = clone(validPackage());
    pkg.signature = {
      algorithm: "HMAC-SHA256",
      keyId: format.SIGNATURE_KEY_ID,
      value: signing.signPackageHashHmacDev(pkg.integrity.packageHash),
    };
    const res = format.verifyPackage(pkg);
    expect(res.valid).toBe(true);
    if (!res.valid) return;
    expect(res.trustLevel).toBe("DEV_LOCAL");
    expect(res.signerKeyId).toBe(format.SIGNATURE_KEY_ID);
  });

  test("legacy HMAC con valor incorrecto → SIGNATURE_INVALID", () => {
    const pkg = clone(validPackage());
    pkg.signature = {
      algorithm: "HMAC-SHA256",
      keyId: format.SIGNATURE_KEY_ID,
      value: signing.signPackageHashHmacDev("0".repeat(64)),
    };
    const res = format.verifyPackage(pkg);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.reason).toBe("SIGNATURE_INVALID");
  });
});

describe("verifyPackage — cadena Ed25519 real (identidad, confianza, revocación)", () => {
  // Identidad TEMPORAL real del entorno (private.pem + <keyId>.pub en ALBRA_HOME)
  const identity = signing.generateSigningKeypair();

  function pkgSignedWithLocalIdentity(): AlbraPackage {
    const pkg = clone(validPackage());
    pkg.signature = {
      format: format.SIGNATURE_FORMAT_V2,
      alg: "ed25519",
      keyId: identity.keyId,
      value: signing.signPackageHash(pkg.integrity.packageHash),
    };
    return pkg;
  }

  test("firma Ed25519 válida con clave aún NO confiable → UNTRUSTED_SIGNER (advertencia)", () => {
    const res = format.verifyPackage(pkgSignedWithLocalIdentity());
    expect(res.valid).toBe(true);
    if (!res.valid) return;
    expect(res.trustLevel).toBe("UNTRUSTED_SIGNER");
    expect(res.signerKeyId).toBe(identity.keyId);
  });

  test("contrato con signedPackagesRequired + clave no confiable → SIGNER_NOT_TRUSTED (fail-closed)", () => {
    const strict = clone(pkgSignedWithLocalIdentity());
    (strict.contract as { security?: Record<string, unknown> }).security = { signedPackagesRequired: true };
    const res = format.verifyPackage(strict);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.reason).toBe("SIGNER_NOT_TRUSTED");
  });

  test("firma Ed25519 con keyId sin material público → SIGNATURE_INVALID", () => {
    const pkg = pkgSignedWithLocalIdentity();
    (pkg.signature as { keyId: string }).keyId = "albra-signer-000000000000";
    const res = format.verifyPackage(pkg);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.reason).toBe("SIGNATURE_INVALID");
  });

  test("clave registrada FULL → TRUSTED; revocada → SIGNING_KEY_REVOKED (prioridad sobre la criptografía)", () => {
    signing.addTrustedKey(identity.keyId, "Laboratorio ALBRA (tmp)", "FULL");
    const trusted = format.verifyPackage(pkgSignedWithLocalIdentity());
    expect(trusted.valid).toBe(true);
    if (!trusted.valid) return;
    expect(trusted.trustLevel).toBe("TRUSTED");

    signing.revokeKey(identity.keyId, "compromiso simulado en test");
    const revoked = format.verifyPackage(pkgSignedWithLocalIdentity());
    expect(revoked.valid).toBe(false);
    if (revoked.valid) return;
    expect(revoked.reason).toBe("SIGNING_KEY_REVOKED");
  });
});
