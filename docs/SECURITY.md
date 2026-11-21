# ALBRA — Modelo de Seguridad

Fuentes: `package/format.ts`, `core/secrets.ts`, `core/package-keys.ts`, `core/registry.ts`,
`core/audit.ts`, `core/logger.ts`, `core/runs.ts`, `contracts/index.ts`.

## 1. Firma de paquetes HMAC-SHA256

- Cada paquete `.albra` se firma con **HMAC-SHA256** sobre el `packageHash`
  (SHA-256 canónico del core: format + formatVersion + manifest + contract + payloadHash).
- Clave raíz: `keys/package-signing.key` — 32 bytes aleatorios (`crypto.randomBytes(32)`)
  generados una sola vez y persistidos en hexadecimal con **modo `0600`**; cacheada en memoria.
- `keyId: "albra-root-2025"` identifica la clave de firma dentro del paquete.
- La verificación (`verifyPackage`) es **obligatoria y en capas**: estructura → checksum por
  archivo → `payloadHash` → `packageHash` → firma. Un paquete con firma inválida
  (`SIGNATURE_INVALID`) se rechaza y se audita `PACKAGE_REJECTED` (severidad ERROR) antes de
  crear cualquier staging. `signedPackagesRequired: true` está declarado en el Security
  Contract de los productos.

## 2. SecretStore AES-256-GCM

- Cifrado autenticado **AES-256-GCM**: formato `v1.<iv-b64>.<authTag-b64>.<cipher-b64>`, con
  IV de 12 bytes aleatorio por secreto y tag de autenticidad (integridad + confidencialidad).
- Clave maestra propia del SecretStore: `keys/master.key` (256 bits, modo `0600`),
  independiente de la clave de firma de paquetes.
- `putSecret / getSecret` persisten en `SecretRecord` (clave única por `(key, productId)`),
  con `hint` opcional; `deleteSecretsFor(productId)` borra los secretos al desinstalar.
- `listSecrets` **nunca devuelve valores**: solo `key`, `hint`, `updatedAt` y el placeholder
  `••••••••`. Los valores descifrados solo existen en memoria para el runtime del producto.
- Los campos de configuración tipo `secret` del Configuration Contract (p. ej. `smtpPassword`
  del CRM) van por esta vía; el installer los excluye deliberadamente del `ConfigRecord`.

## 3. Redaction defensiva

`redactValue()` recorre cualquier estructura (string, array u objeto) antes de persistir:

- Claves que casen con `secret | password | token | api-key | credential | cipher`
  (case-insensitive) → `••••••••`.
- Strings que parezcan secretos (misma regex sobre el contenido) → `••••••••`.

Se aplica **en todos los puntos de persistencia**: `Run.finish()` (pasos y resultado del
lifecycle run), `audit()` (detalle del evento) y `log()` (canal USER/SYSTEM/DEBUG/AUDIT).
Por eso diagnósticos, reportes y UI nunca filtran credenciales, aunque el código las maneje.

## 4. Locks de operación

`withLock(productId, fn)` (Registry) garantiza **una operación de ciclo de vida a la vez por
producto**: instalación, actualización, rollback y desinstalación toman el lock; un segundo
intent concurrente falla con `PRODUCT_BUSY`. El lock se libera siempre en `finally`.
Productos distintos no se bloquean entre sí (aislamiento operativo).

## 5. Validación de contratos

- `parseProductContract(raw)` valida el contrato completo con Zod y devuelve errores por ruta
  (`path: message`); se ejecuta en preflight, tras el staging (`CONTRACT_INVALID_AFTER_STAGE`)
  y antes de cualquier update (`CONTRACT_INVALID`).
- `checkCompatibility()` aplica las reglas de plataforma/arquitectura/versión y produce
  `COMPATIBLE | INCOMPATIBLE | UPGRADE_REQUIRED | MIGRATION_REQUIRED` con razones.
- Un contrato inválido es un `BLOCKER`: no hay instalación ni actualización sin contrato válido.

## 6. Audit trail

`AuditEvent` registra los eventos mínimos obligatorios del estándar ALBRA, con `actor`
(default `platform`), `severity` (`INFO|WARN|ERROR`), `detail` **redactado** y `productId`:

```
INSTALL_STARTED/COMPLETED/FAILED · UPDATE_STARTED/COMPLETED/FAILED/ROLLED_BACK
START_COMPLETED · STOP_COMPLETED · REPAIR_STARTED/COMPLETED
UNINSTALL_STARTED/COMPLETED · BACKUP_CREATED · RESTORE_COMPLETED
CONFIG_CHANGED · PROVIDER_CHANGED · LICENSE_CHANGED
PACKAGE_VERIFIED · PACKAGE_REJECTED
CERTIFICATION_COMPLETED · CLEANROOM_RESET · DIAGNOSTICS_COLLECTED
```

Cada evento también se refleja en el canal `AUDIT` del log estructurado. Ejemplos reales:
`PACKAGE_VERIFIED` guarda los primeros 16 caracteres del `packageHash`; `PACKAGE_REJECTED`
guarda la `reason` exacta del rechazo.

## 7. Otras garantías

- **Integridad de archivos**: `PackageFileEntry.sha256` por archivo + verificación byte a
  byte del staging (`STAGE_CHECKSUM_MISMATCH`) + checksums rápidos del adapter para disco.
- **Escritura atómica**: `writeFileAtomic` (tmp + rename) y `commitDirectory` (rename de
  staging → app) evitan estados intermedios visibles o corruptos.
- **Permisos de llaves**: ambas master keys nacen con `mode: 0o600`.
- **Clasificación de datos**: `dataClassification` por producto (`confidential` para CRM) y
  `permissions` declaradas (`data:read`, `data:write`, `net:smtp`) en el Security Contract.
- **Defensa path-traversal**: la bóveda solo acepta nombres de archivo planos (`path.basename`).
- **Migraciones de riesgo**: `MigrationSpec.risk = HIGH` exige confirmación explícita.

## 8. Socket de Docker montado (`/var/run/docker.sock`): riesgo y mitigaciones

El INSTALADOR despliega en contenedores reales **controlando el Docker del
host** (`deploy/instalador-compose.yml` monta el socket). Montar el socket es
equivalente a dar **root en el host** a quien lo controle: un proceso
comprometido dentro del contenedor podría crear contenedores privilegiados,
acceder al filesystem del host o controlar todo el runtime. Es la decisión
de diseño del producto (motor único, sin un segundo Docker), y se asume con
mitigaciones explícitas:

- **Publicación solo en loopback**: ni el INSTALADOR ni el PANEL publican
  puertos más allá de `127.0.0.1` (`ports: "127.0.0.1:3000:3000"` y el
  PANEL en `127.0.0.1:<PANEL_PORT>`). No hay exposición a la red: para
  alcanzar la API hay que ser un proceso local del host o estar en la red
  privada `albra-agents`.
- **Contrato EEC autenticado**: toda operación de ciclo de vida pasa por
  `POST /api/ops` con `Authorization: Bearer <ops-token>` (32 bytes del
  SecretStore, cifrado AES-256-GCM), ventana temporal de 5 minutos,
  anti-replay por nonce persistente e idempotencia por requestId. Sin token
  válido, el socket montado no da órdenes al INSTALADOR.
- **Polling de runs autenticado**: `verifyRunAccess` exige token para acceso
  vía gateway (XFF no-loopback); local directo solo si la conexión es
  loopback. Fail-closed ante combinaciones ambiguas.
- **Aislamiento entre productos**: cada producto desplegado vive en su
  proyecto Compose con red privada `albra-agents`, sin puertos publicados al
  host salvo el PANEL; los volúmenes son por producto y la desinstalación
  solo los purga con confirmación explícita del operador.
- **No exponer el puerto del INSTALADOR**: el puerto 3000 del contenedor
  core NUNCA debe republicarse a `0.0.0.0` ni reverse-proxiarse a Internet.
  Si se necesita acceso remoto, hacer pasar por la capa EEC (token) y no por
  el socket.
- **Logs sin credenciales**: `redactValue()` cubre runs, audit y logs; el
  token de operaciones nunca se imprime completo (los scripts solo lo usan
  en memoria).
- **Reducir superficie futura** (no aplicado todavía, documento como
  pendiente): rootless Docker o socket-proxy con allowlist de endpoints
  (`/containers/*`, `/images/*`, `/networks/*`, `/volumes/*`) reducirían el
  privilegio efectivo del contenedor core sin cambiar la arquitectura.

En resumen: el riesgo residual aceptado es "cualquier proceso que ya pueda
ejecutar código en el host o en el contenedor core es de confianza local";
la frontera de seguridad contra terceros es el loopback + el token EEC + la
red privada, no el aislamiento del socket.
