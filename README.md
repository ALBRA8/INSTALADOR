# ALBRA INSTALADOR

El INSTALADOR es el núcleo del ecosistema ALBRA: una aplicación Next.js que
instala, despliega, actualiza, verifica y desinstala productos (como el
PANEL DE CONTROL y agentes como el chismoso) **en contenedores Docker reales**
en el equipo del usuario, controlando todo el ciclo de vida a través de un
contrato autenticado (EEC), firmas verificables e imágenes fijadas por digest
sha256.

Arquitectura resumida:

- **Máquina de instalación de 15 pasos** (DISCOVER → … → COMPLETE) con
  instalación transaccional (PREPARE → STAGE → COMMIT → ROLLBACK).
- **Contrato de operaciones EEC** (`/api/ops`): Bearer + ventana temporal +
  nonce anti-replay durable + idempotencia por requestId; polling de runs en
  `/api/runs/<runId>`.
- **Motor Docker Compose real**: pinning de imágenes por digest, red privada
  `albra-agents`, volúmenes nombrados, healthchecks y desinstalación sin
  perder datos (purga solo con confirmación explícita).
- **Cadena de confianza**: paquetes `.albra` con integridad sha256 y firma
  (Ed25519 con almacén de confianza y revocación; HMAC local como modo DEV).

## Requisitos

- Linux con **Docker Engine + Compose v2** (el INSTALADOR controla el Docker
  del host; ver docs/SECURITY.md para las implicaciones del socket).
- `curl`, `bash` y ~5 GB de espacio libre.
- Opcional para desarrollo: [Bun](https://bun.sh).

## Despliegue unificado (INSTALADOR → PANEL → agente)

```bash
bash deploy/unified-up.sh
```

El script ejecuta 10 pasos sin que edites código: requisitos del equipo →
Docker/Compose → configuración → build de la imagen del INSTALADOR →
redes y volúmenes → salud del INSTALADOR → token de operaciones EEC →
INSTALL del PANEL desde el INSTALADOR → INSTALL del agente (chismoso) →
verificación de conectividad y resumen de salud.

Variables útiles: `PANEL_PORT=3900` (puerto del PANEL, por defecto 3900) y
`AGENT_PRODUCT=chismoso` (agente a instalar).

## Credenciales tras el despliegue

- **PANEL (UI)**: `http://127.0.0.1:3900` — el login es el
  `EEC_OPERATOR_PASSWORD` generado por el despliegue. El script imprime el
  comando para recuperarlo:
  ```bash
  docker compose -f deploy/instalador-compose.yml exec core cat /app/albra-data/products/panel-de-control/app/.env.albra
  ```
- **INSTALADOR (API + consola)**: `http://127.0.0.1:3000` — salud en
  `/api/system`, contrato en `GET /api`, operaciones autenticadas en
  `/api/ops` (token gestionado por el SecretStore; rota con
  `POST /api/ops/token {confirm:true}`).
- Ambos servicios solo escuchan en `127.0.0.1` (loopback): no hay exposición
  a la red salvo que la añadas explícitamente.

## Desinstalación

```bash
# Detener contenedores conservando los datos (bd + bóveda + productos)
docker compose -f deploy/instalador-compose.yml down

# Borrar TODO (contenedores, redes y volúmenes persistentes) — destructivo
docker compose -f deploy/instalador-compose.yml down -v
```

La desinstalación de un producto individual se hace desde el PANEL o vía
contrato EEC (`operation: "UNINSTALL"`); los volúmenes de datos se conservan
salvo `purgeData: true` con `dataMode: "DELETE"`.

## Documentación

| Documento | Contenido |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Arquitectura general por capas |
| [docs/DEPLOYMENT-UNIFIED.md](docs/DEPLOYMENT-UNIFIED.md) | Despliegue unificado Docker en detalle |
| [docs/EEC-CONTRACT.md](docs/EEC-CONTRACT.md) | Contrato de operaciones EEC (auth, nonces, runs) |
| [docs/SECURITY.md](docs/SECURITY.md) | Modelo de seguridad y riesgos (incluye docker.sock) |
| [docs/TRUST-CHAIN.md](docs/TRUST-CHAIN.md) | Firmas, digests y cadena de confianza |
| [docs/PACKAGE-FORMAT.md](docs/PACKAGE-FORMAT.md) | Formato de paquetes `.albra` |
| [docs/LIFECYCLE.md](docs/LIFECYCLE.md) | Ciclo de vida de productos (instalar/actualizar/desinstalar) |
| [docs/GITHUB-SOURCES.md](docs/GITHUB-SOURCES.md) | Instalación desde fuentes GitHub verificadas |
| [docs/E2E-EVIDENCE.md](docs/E2E-EVIDENCE.md) | Evidencia E2E y protocolo de certificación en host real |
| [docs/TESTING-CERTIFICATION.md](docs/TESTING-CERTIFICATION.md) | Pruebas y certificación |

## Desarrollo

```bash
bun install          # dependencias
bun run dev          # servidor de desarrollo (:3000)
bun run typecheck    # tsc --noEmit
bun run lint         # eslint
bun test             # suite de pruebas
bun run build        # build de producción
```

CI: `.github/workflows/ci.yml` ejecuta install congelado → prisma generate →
typecheck → lint → tests → build en cada push/PR a `main`.
