/**
 * ALBRA — Tests del contrato de operaciones EEC (core/ops.ts).
 *
 * Ejercitan la lógica REAL de executeOps con la base de datos sustituida por
 * el fake durable (nonce + idempotencia + resultados) y los motores de
 * despacho simulados. Cubre lo exigido por la orden:
 *   - ventana temporal (REQUEST_EXPIRED por vencimiento y por issuedAt futuro)
 *   - anti-replay persistente por nonce (NONCE_REPLAYED) y su purga
 *   - idempotencia durable por requestId (reintento NO re-ejecuta)
 *   - complementariedad: idempotencia (mismo requestId) tiene prioridad sobre
 *     el nonce; un nonce repetido con requestId distinto se rechaza.
 *
 * NOTA: todos los mocks son SUPERSETS de la superficie del módulo real,
 * porque bun test comparte el registro de módulos entre archivos.
 * installer/uninstaller NO se mockean aquí (se testean en sus propios files).
 */
import crypto from "node:crypto";
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { installFakeDb, type FakeDbState } from "./testing/fake-db";

const state: FakeDbState = installFakeDb();

// ── Estado mutable de los mocks de despacho (accesible desde los tests) ──
let installedRow: Record<string, unknown> | null;
let containerRow: Record<string, unknown> | null;

mock.module("@/lib/albra/core/audit", () => ({ audit: async () => ({}) }));
mock.module("@/lib/albra/core/logger", () => ({ log: async () => ({}) }));
mock.module("@/lib/albra/core/secrets", () => ({
  encryptSecret: (plain: string) => plain,
  decryptSecret: () => null,
  putSecret: async () => ({}),
  getSecret: async () => null,
  listSecrets: async () => [],
  deleteSecretsFor: async () => 0,
  redactValue: (value: unknown) => value,
  REDACTION_PLACEHOLDER: "[REDACTED]",
}));
mock.module("@/lib/albra/core/registry", () => ({
  getContainerDeployment: async () => containerRow,
  listContainerDeployments: async () => [],
  registerContainerDeployment: async () => ({}),
  updateContainerDeploymentState: async () => ({}),
  getInstalled: async () => installedRow,
  requireInstalled: async () => installedRow,
  listInstalled: async () => (installedRow ? [installedRow] : []),
  setState: async () => ({}),
  isLocked: () => false,
  withLock: async (_id: string, fn: () => Promise<unknown>) => fn(),
}));
mock.module("@/lib/albra/core/runtime", () => ({
  startProductCore: async () => ({ ok: true, pid: 4242, port: 4100 }),
  stopProductCore: async () => ({ ok: true }),
  startProduct: async () => ({ ok: true, pid: 4242, port: 4100, detail: "proceso activo (mock)" }),
  stopProduct: async () => ({ ok: true, detail: "detenido (mock)" }),
  restartProduct: async () => ({ ok: true, pid: 4243, port: 4100, detail: "reiniciado (mock)" }),
  isRunning: async () => true,
  getRuntimeEvidence: async () => ({
    osState: "PROCESS",
    pid: 4242,
    port: 4100,
    startedAt: null,
    uptimeS: null,
    identityVerified: null,
    portServing: null,
    healthProbe: null,
    lastHeartbeatAt: null,
  }),
}));
mock.module("@/lib/albra/core/health", () => ({
  runHealthChecks: async () => ({ overall: "HEALTHY", checks: [] }),
  latestHealth: async () => null,
}));
mock.module("@/lib/albra/core/access-key", () => ({
  accessApiUrl: () => "http://127.0.0.1:9999",
  accessApiLabel: () => "mock",
  getOrCreateServiceKey: async () => "k".repeat(64),
  validateProjectAccessKey: async () => ({ ok: true, plan: "PRO" }),
  accessRejectMessage: () => "rechazo (mock)",
}));
mock.module("@/lib/albra/core/backup", () => ({
  createBackup: async () => ({ id: "backup-mock-1" }),
  listBackups: async () => [],
  restoreBackup: async () => ({ ok: true }),
  latestBackup: async () => null,
  deleteBackupsFor: async () => ({}),
}));
mock.module("@/lib/albra/core/diagnostics", () => ({
  collectDiagnostics: async () => ({ productId: "test-product" }),
}));
mock.module("@/lib/albra/products/catalog", () => ({
  // SUPERSET de la superficie real del catálogo: cualquier consumidor que
  // cargue después (p. ej. health.ts real cacheado por otro test file) encuentra todos sus símbolos.
  CRM_SEEDS: {},
  LEADS_SEEDS: {},
  CONTAINER_DEPLOYMENT_SOURCES: {},
  CHISMOSO_DEPLOYMENT_JSON: "",
  PANEL_DEPLOYMENT_JSON: "",
  CATALOG: [],
  PACKAGE_BUILDS: [],
  fileEntries: (files: Array<{ path: string; content: string }>) => files.map(f => ({ path: f.path, sha256: "", content: f.content, encoding: "utf8" as const })),
  getContractFor: () => null,
  getLatestVersion: () => undefined,
  getBaseVersion: () => null,
}));

const { executeOps } = await import("./ops");

/** Aserción de rechazo tipada: el contrato acepta `boolean`, el narrowing
 *  manual por `res.accepted` no basta — se extrae el error explícitamente. */
function expectReject(res: Awaited<ReturnType<typeof executeOps>>, code: string): void {
  expect(res.accepted).toBe(false);
  const err = res.accepted === false && "error" in res ? res.error : undefined;
  expect(err?.code).toBe(code);
}

function rand(n: number): string {
  return crypto.randomBytes(n).toString("hex");
}

interface BaseRequest {
  contractVersion: string;
  requestId: string;
  operation: string;
  productId: string;
  params: Record<string, unknown>;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
}

function baseRequest(over: Partial<BaseRequest> = {}): BaseRequest {
  return {
    contractVersion: "1.0.0",
    requestId: `req-${rand(8)}`,
    operation: "STATUS",
    productId: "test-product",
    params: {},
    nonce: `n-${rand(16)}`,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    ...over,
  };
}

function instRow(): Record<string, unknown> {
  return {
    productId: "test-product",
    displayName: "Producto de prueba",
    version: "1.0.0",
    state: "RUNNING",
    health: "HEALTHY",
    pid: 4242,
    port: 4100,
    lastExitEvidence: null,
    lastHealthAt: null,
  };
}

beforeEach(() => {
  installedRow = instRow();
  containerRow = null;
  state.installed.clear();
  state.nonces.clear();
  state.opResults.clear();
  state.calls.installedUpsert = 0;
  state.calls.installedDelete = 0;
  state.calls.nonceCreate = 0;
  state.calls.nonceDeleteMany = 0;
  state.calls.opResultCreate = 0;
});

describe("executeOps — validación del contrato", () => {
  test("STATUS acepta y devuelve evidencia real del estado", async () => {
    const res = await executeOps(baseRequest());
    expect(res.accepted).toBe(true);
    if (!res.accepted) return;
    expect(res.operation).toBe("STATUS");
    const st = (res.result as { state: Record<string, unknown> }).state;
    expect(st.productId).toBe("test-product");
    expect(st.state).toBe("RUNNING");
    expect(st.osState).toBe("PROCESS");
    expect(st.health).toBe("HEALTHY");
  });

  test("contractVersion distinta → INVALID_CONTRACT_VERSION", async () => {
    const res = await executeOps(baseRequest({ contractVersion: "9.9.9" }));
    expectReject(res, "INVALID_CONTRACT_VERSION");
  });

  test("operación fuera del enum → UNSUPPORTED_OPERATION", async () => {
    const res = await executeOps(baseRequest({ operation: "DESTROY_ALL" }));
    expectReject(res, "UNSUPPORTED_OPERATION");
  });

  test("nonce menor a 16 caracteres → VALIDATION_ERROR", async () => {
    const res = await executeOps(baseRequest({ nonce: "corto" }));
    expectReject(res, "VALIDATION_ERROR");
  });
});

describe("executeOps — ventana temporal", () => {
  test("solicitud vencida al recibirse → REQUEST_EXPIRED (fail-closed)", async () => {
    // Válida para el schema (expiresAt ≥ issuedAt, ventana ≤ 5 min) pero ya
    // vencida respecto del reloj del INSTALADOR al momento del recibo.
    const issuedAt = new Date(Date.now() - 240_000).toISOString();
    const expiresAt = new Date(Date.now() - 180_000).toISOString();
    const res = await executeOps(baseRequest({ issuedAt, expiresAt }));
    expectReject(res, "REQUEST_EXPIRED");
  });

  test("issuedAt más de 60s en el futuro → REQUEST_EXPIRED", async () => {
    const future = new Date(Date.now() + 120_000).toISOString();
    const res = await executeOps(baseRequest({ issuedAt: future, expiresAt: new Date(Date.now() + 300_000).toISOString() }));
    expectReject(res, "REQUEST_EXPIRED");
  });
});

describe("executeOps — anti-replay por nonce (durable)", () => {
  test("el nonce queda persistido tras una solicitud aceptada", async () => {
    const req = baseRequest();
    const res = await executeOps(req);
    expect(res.accepted).toBe(true);
    expect(state.nonces.has(req.nonce)).toBe(true);
    expect(state.calls.nonceCreate).toBe(1);
  });

  test("mismo nonce con requestId DISTINTO → NONCE_REPLAYED (aunque la ventana siga vigente)", async () => {
    const req = baseRequest();
    const first = await executeOps(req);
    expect(first.accepted).toBe(true);
    const replay = await executeOps(baseRequest({ nonce: req.nonce }));
    expectReject(replay, "NONCE_REPLAYED");
  });

  test("nonce expirado en el store es purgado → el mismo valor vuelve a ser utilizable", async () => {
    const stale = `n-${rand(16)}`;
    state.nonces.set(stale, new Date(Date.now() - 3_600_000));
    const res = await executeOps(baseRequest({ nonce: stale }));
    expect(res.accepted).toBe(true);
  });
});

describe("executeOps — idempotencia durable por requestId", () => {
  test("misma solicitud repetida devuelve el resultado ORIGINAL sin re-ejecutar", async () => {
    const req = baseRequest({ operation: "START" });
    const first = await executeOps(req);
    expect(first.accepted).toBe(true);
    const second = await executeOps({ ...req });
    expect(second.accepted).toBe(true);
    // UNA sola ejecución real: el resultado durable se registró exactamente una vez
    expect(state.calls.opResultCreate).toBe(1);
    // Ambas respuestas son equivalentes (resultado original persistido)
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    // El resultado original quedó persistido con accepted:true
    const stored = state.opResults.get(req.requestId);
    expect(stored?.accepted).toBe(true);
  });

  test("el FALLO también es idempotente: mismo requestId devuelve el mismo error", async () => {
    installedRow = null; // STATUS sobre producto no instalado → PRODUCT_NOT_INSTALLED
    const req = baseRequest({ operation: "STATUS" });
    const first = await executeOps(req);
    expectReject(first, "PRODUCT_NOT_INSTALLED");
    const second = await executeOps({ ...req });
    expectReject(second, "PRODUCT_NOT_INSTALLED");
    // El fallo quedó registrado de forma durable con accepted:false
    const stored = state.opResults.get(req.requestId);
    expect(stored?.accepted).toBe(false);
  });
});
