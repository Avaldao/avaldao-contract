# AGENTS.md — Contexto de `avaldao-contract`

Guía de contexto para agentes de IA que trabajen en este repositorio.

---

## 1. Qué es Avaldao

Sistema de **avales con garantía en criptoactivos**, desarrollado por **ACDI** en el marco del programa *"El Futuro está en el Monte" (EFEM)*. Permite que un emprendedor sin acceso al crédito bancario compre a crédito en un comercio, respaldado por un fondo de garantía colectivo en blockchain.

**Flujo del negocio:**

1. La organización avalista (**Avaldao**) mantiene un **fondo de garantía** con criptoactivos.
2. Se crea un aval por un monto en **centavos de USD**, pagadero en cuotas.
3. Al firmarse el aval por las **cuatro partes**, se **bloquean** del fondo los tokens equivalentes al monto avalado.
4. A medida que el avalado paga sus cuotas, los fondos se **desbloquean** y vuelven al fondo de garantía.
5. Si el avalado incumple, el comercio **abre un reclamo** y, tras el vencimiento, se **ejecuta la garantía**: los tokens bloqueados se transfieren al comercio.

**Red:** RSK / Rootstock (sidechain de Bitcoin). Tokens: RBTC, RIF, DOC.

**Participantes de un aval** (siempre en este orden en los arrays `_users`):

| Índice | Rol | Constante |
|---|---|---|
| 0 | Avaldao (organización avalista) | `AVALDAO_ROLE` |
| 1 | Solicitante | `SOLICITANTE_ROLE` |
| 2 | Comerciante | `COMERCIANTE_ROLE` |
| 3 | Avalado | `AVALADO_ROLE` |

---

## 2. Esquema de smart contracts

### 2.1 Vista general

```
                    ┌────────────────────────────────┐
                    │        Kernel (Aragon DAO)     │
                    │    ┌────────────────────┐      │
                    │    │        ACL         │      │  ← única fuente de verdad
                    │    └────────────────────┘      │     de "quién puede qué"
                    └────────────────────────────────┘
                     ▲ escribe       ▲ lee      ▲ lee
                     │               │          │
        ┌────────────┴───┐  ┌────────┴──────┐  ┌┴──────────────────────┐
        │  Admin (app)   │  │ Avaldao (app) │  │ FondoGarantiaVault    │
        │  [efem]        │  │               │  │ (app)                 │
        └────────────────┘  └───────────────┘  └───────────────────────┘
                 ▲                  │  new              ▲
            adminUser               ▼                   │ transfer / deposit
                            ┌───────────────┐            │
                            │     Aval      │────────────┘
                            │  (1 x aval)   │
                            └───────────────┘
                              ▲ fuera del ACL
                              │ custodia los fondos bloqueados
```

Los tres contratos marcados `(app)` se instalan como **apps de la misma DAO** vía
`dao.newAppInstance()` → quedan detrás de un `AppProxyUpgradeable`.
`Aval` **no** es una app: se crea con `new` y es inmutable.

### 2.2 Contratos de este repo (`contracts/`)

| Contrato | Tipo | Responsabilidad |
|---|---|---|
| `Avaldao.sol` | `AragonApp` (proxy upgradeable) | Registro de avales (`avalesIds` + `Aval[]`), creación (`saveAval`, `auth(AVALDAO_ROLE)`), transferencia de fondos hacia avales (`transferFund`, `onlyByAval`), desbloqueo masivo periódico (`unlockFunds`). Guarda el `DOMAIN_SEPARATOR` de EIP-712. |
| `Aval.sol` | Contrato común, **uno por aval**, **inmutable** | ~650 líneas. Máquina de estados, cuotas, reclamos, firma múltiple EIP-712, y toda la lógica de conversión fiat↔token. **Custodia los fondos bloqueados.** |
| `FondoGarantiaVault.sol` | `Vault` de Aragon + extensión | Fondo de garantía. Tokens habilitados (`enableToken`), `ExchangeRateProvider`, balances en fiat (`getTokensBalanceFiat`, `getTokenBalance`). |
| `Constants.sol` | Constantes | Roles del negocio y strings de error. Hereda de `EfemConstants` y `EtherTokenConstant`. |

**Máquina de estados de `Aval`:**

```
Solicitado ──> Rechazado
     │
     └──────> Aceptado ──(sign: 4 firmas + lock de fondos)──> Vigente ──> Finalizado
```

- `Cuota.status`: `Pendiente` → `GarantiaCancelada` | `GarantiaEjecutada`
- `Reclamo.status`: `Vigente` → `Cerrado`

**Funciones clave de `Aval` y quién las puede llamar:**

| Función | Autorización |
|---|---|
| `addCuota` | `onlyByAvaldaoContract` |
| `sign` | `require(avaldao == msg.sender)` |
| `unlockFundAuto` | `onlyByAvaldaoContract` |
| `unlockFundManual` | `require(solicitante == msg.sender)` |
| `openReclamo` | `require(comerciante == msg.sender)` |
| `ejecutarGarantia` | `require(solicitante == msg.sender)` |

> **El sistema usa dos modelos de permisos en paralelo:** ACL de Aragon para las apps,
> comparación directa de direcciones para los `Aval`.

### 2.3 Contratos del repo hermano (`../efem-contract`, publicado como `@acdi/efem-contract@1.0.0`)

| Contrato | Acoplamiento a Aragon | Responsabilidad |
|---|---|---|
| `Admin.sol` | **Total** — es `AragonApp` y manipula el ACL directamente | Administración de usuarios y roles. `setUserRoles`, `hasUserRole`. |
| `ExchangeRateProvider.sol` | Sólo `SafeMath` | Cotización en USD de RBTC/RIF/DOC leyendo oráculos de Money on Chain (`IMoCState`, `IRoCState`). DOC a precio fijo. |
| `EfemConstants.sol` | Ninguno | `ADMIN_ROLE`, `SET_EXCHANGE_RATE_PROVIDER_ROLE`, `ENABLE_TOKEN_ROLE`. |
| `mocks/` | Ninguno | `MoCStateMock`, `RoCStateMock`, `DocTokenMock`, `RifTokenMock` para regtest. |

### 2.4 Modelo de permisos — cómo funciona realmente

`Avaldao` y `Admin` **no se referencian entre sí**. El único punto de contacto es el ACL:

1. En el deploy, `Admin` recibe `CREATE_PERMISSIONS_ROLE` **sobre el ACL** → es el contrato más privilegiado del sistema.
2. `Admin.initialize()` crea `ADMIN_ROLE` sobre sí mismo, con su **propio proxy como permission manager**.
3. El admin llama `Admin.setUserRoles(...)` (`auth(ADMIN_ROLE)`), que escribe en el ACL: `acl.createPermission(user, avaldaoApp, AVALDAO_ROLE, adminProxy)`.
4. Cuando alguien llama `Avaldao.saveAval()`, el `auth(AVALDAO_ROLE)` heredado de `AragonApp` consulta `kernel().hasPermission(...)` → ACL.
5. `Admin.hasUserRole()` es un passthrough a `acl.hasPermission()`, consumido **off-chain** por scripts y (verificar) la dApp.

**Detalles no obvios:**

- Los roles del negocio (`AVALDAO_ROLE`, `SOLICITANTE_ROLE`, …) **nunca se crean en el deploy**. Se crean *lazy*, la primera vez que `setUserRoles` los otorga. El deploy sólo crea los tres roles del vault (`SET_EXCHANGE_RATE_PROVIDER_ROLE`, `ENABLE_TOKEN_ROLE`, `TRANSFER_ROLE`).
- Al pasar el proxy de `Admin` como permission manager, **sólo `Admin` puede revocar esos roles después**. Si `Admin` queda inutilizable, los roles quedan congelados.

### 2.5 Upgradeabilidad

- `Avaldao`, `FondoGarantiaVault` y `Admin` **son upgradeables** (`AppProxyUpgradeable`). Se actualizan con `dao.setApp(APP_BASES_NAMESPACE, appId, nuevaBase)` — helpers `setApp` / `newOrSetApp` en `scripts/dao.js`.
- **`Aval` es inmutable.** Y es el contrato que custodia los fondos bloqueados. Un bug en `Aval` sólo se corrige para avales *futuros*; los existentes quedan con la lógica vieja y los fondos adentro.
- Quien controla los upgrades es quien tenga `APP_MANAGER_ROLE` sobre el Kernel: en el deploy es **una sola EOA (el deployer)**, sin timelock ni multisig. Riesgo de custodia vigente.
- El `DOMAIN_SEPARATOR` se calcula sobre la dirección del **proxy** y vive en su storage → un upgrade **no** invalida firmas EIP-712; un **redeploy sí**.

---

## 3. Stack técnico actual

- **Solidity 0.4.24** con `pragma experimental ABIEncoderV2`, optimizer en `runs: 1`.
- **AragonOS v4.4**: `AragonApp` (auth), `apps-vault/Vault`, `SafeMath`, `SafeERC20`, `EtherTokenConstant`.
- **Buidler** (predecesor de Hardhat) + `@aragon/buidler-aragon` + `buidler-deploy` + `@nomiclabs/buidler-truffle5`.
- `deploy/deploy.js` levanta una **DAO Aragon completa** (Kernel, ACL, `DAOFactory`, `EVMScriptRegistryFactory`) e instala las tres apps.
- Redes: `rskRegtest` (local, `:4444`), `rskTestnet`, `rskMainnet`. Hay direcciones de mainnet configuradas.
- ADRs en `docs/adr/` (formato MADR).

### Restricciones a respetar

- **Tamaño de bytecode:** `Aval.sol` roza el límite de **EIP-170**. Cuando sea posible, delegar lógica en librerías. Se mide con `npm run bytecode-size` (`scripts/bytecode-size.js`), que lee `artifacts/` y reporta los bytes libres hasta el límite; acepta un filtro opcional por nombre de contrato (`npm run bytecode-size Avaldao`).
- **`evmVersion` fijado explícitamente** en `buidler.config.js`: RSK **no soporta el opcode `PUSH0`** (Shanghai). Hoy está en `byzantium` (el default de 0.4.24); en la migración a Solidity 0.8 debe ser **`paris`** o inferior, nunca el default del compilador.

---

## 4. Deuda técnica y plan de migración

### 4.1 El stack está discontinuado (verificado, septiembre 2026)

| Componente | Estado | Evidencia |
|---|---|---|
| [`aragon/aragon-apps`](https://github.com/aragon/aragon-apps) | **Archivado** | Último push: 2023-03-08 |
| [`aragon/buidler-aragon`](https://github.com/aragon/buidler-aragon) | **Archivado** | Último push: 2023-03-08 |
| [`aragon/aragonOS`](https://github.com/aragon/aragonOS) | No archivado, pero discontinuado | Último push: 2023-03-08; descripción `(Aragon 1)` |
| [`@aragon/apps-vault`](https://www.npmjs.com/package/@aragon/apps-vault) | Sin releases | `4.1.0` es de **abril de 2019** (es la versión que usamos) |
| Aragon Association | **Disuelta en 2024** | [anuncio](https://blog.aragon.org/a-new-chapter-for-the-aragon-project/), [Legacy Product Update](https://blog.aragon.org/legacy-product-update/) |
| Buidler | Reemplazado por Hardhat | [`nomiclabs/buidler` redirige a `NomicFoundation/hardhat`](https://github.com/nomiclabs/buidler) |

> ⚠️ **No repetir el error de decir "todo el stack está archivado".** `aragonOS` y `aragon/client`
> **no** figuran como archivados en GitHub. Sólo `aragon-apps` y `buidler-aragon` lo están.
> Verificar antes de afirmar.

### 4.2 Decisión de migración

**Destino: Solidity 0.8 + OpenZeppelin, tooling en Hardhat 3.**

| Actual | Reemplazo | Nota |
|---|---|---|
| `AragonApp.auth(ROLE)` | OZ `AccessControl` (`onlyRole`) | Mapeo 1:1, los roles ya son `bytes32 = keccak256("...")` |
| `AppProxyUpgradeable` + `onlyInit` | OZ UUPS + `Initializable` | Sólo si se conserva upgradeabilidad |
| `Kernel` / `ACL` / factories | **Nada** | Se borra `scripts/dao.js` y el bloque DAO del deploy |
| `apps-vault/Vault` | Vault propio mínimo | Sólo se usan `deposit`, `transfer`, `balance`, fallback payable |
| `SafeMath` | Aritmética nativa 0.8 | — |
| `SafeERC20` de Aragon | OZ `SafeERC20` | ⚠️ **Cambio semántico**: el de Aragon devuelve `bool`, el de OZ revierte. El patrón `require(token.safeApprove(...), ERROR_...)` de `Aval.sol` cambia de forma. |
| `EtherTokenConstant.ETH` | `address constant ETH = address(0)` local | — |
| Buidler + plugins | Hardhat 3 + `hardhat-deploy` + ethers v6 | Fijar `evmVersion: "paris"` |

**Aragon OSx (Aragon 2) fue evaluado y descartado.** Está activo y bien diseñado (`PermissionManager`, plugins, Solidity 0.8), y conceptualmente es una migración *más corta* que OZ. Pero: **RSK no está entre sus 28 redes soportadas** ([osx-commons](https://github.com/aragon/osx-commons)), habría que desplegar y operar el framework entero (~15 contratos + ENS + Management DAO) vía [protocol-factory](https://github.com/aragon/protocol-factory), y **no ahorra nada del trabajo duro** (reescritura a 0.8, rediseño de `Admin`, migración de avales) — es una capa adicional, no un sustituto. Revisar la decisión si Aragon despliega en Rootstock o si la gobernanza por DAO pasa a ser requisito de producto.

### 4.3 Orden de trabajo

1. Escribir el **ADR-0002** que supersede al ADR-0001 (que eligió Aragon ACL sobre OpenZeppelin por su integración con Aragon DAO — argumento hoy caduco).
2. Borrar el lastre muerto (`app/`, `arapp.json`, `manifest.json`, plugin de Aragon) — **sin riesgo**.
3. Buidler → **Hardhat 3 manteniendo Solidity 0.4.24**, para desacoplar los dos cambios. Si algo se rompe, se sabe que fue el tooling y no el compilador.
4. **`efem-contract` primero**: a 0.8 + OZ, con `Admin` rediseñado. Publicar como v2.
5. `avaldao-contract` a 0.8 contra la nueva versión de efem.

### 4.4 Riesgos abiertos de la migración

- **`Admin.sol` se rediseña, no se migra.** Es el único contrato cuya razón de existir *es* el ACL de Aragon. Con `AccessControl` el equivalente es, en el caso simple, **nada**: el titular del `DEFAULT_ADMIN_ROLE` llama `grantRole` directo. Pero `setUserRoles` hoy otorga/revoca **varios roles sobre varias apps en una sola transacción** — con OZ son N transacciones salvo que se escriba un contrato batch. Y `hasUserRole` se consume off-chain: **verificar qué usa la dApp antes de eliminarlo**.
- **Firmas EIP-712:** un redeploy cambia la dirección del contrato e invalida las firmas existentes. Los avales en estado `Aceptado` sin firmar quedan colgados si no se planifica.
- **Migración de estado:** cada `Aval` es un contrato propio con fondos bloqueados. Hay que planificar la migración de los avales vigentes y de los fondos del vault.
- **Custodia:** hoy el `APP_MANAGER_ROLE` está en una EOA. En la migración, el `DEFAULT_ADMIN_ROLE` debería quedar en un contrato reemplazable (un **Safe**, que sí está desplegado en RSK), no en una EOA.
- **Rediseño a considerar:** que los fondos queden siempre en el vault (upgradeable) con contabilidad por aval, y que `Aval` sea sólo estado y reglas. Hoy el contrato inmutable es el que custodia la plata.

### 4.5 Otras deudas conocidas en el código

- ~~Los IDs de aval no se validan como únicos~~ **Resuelto**: `saveAval` revierte con `AVALDAO_AVAL_ID_DUPLICADO` (mapping `avalAddress[keccak256(id)]`, como en `contractsv2`). Al ser storage nuevo al final del layout, sólo es efectivo en una DAO nueva: en un proxy existente los avales previos no están en el mapping.
- ~~`montoFiat.div(cuotasCantidad)` trunca~~ **Resuelto**: la última cuota absorbe el resto (1000 en 3 cuotas → 333 + 333 + 334). Rige sólo para avales creados después del upgrade de `Avaldao`; los avales existentes con resto conservan ese remanente bloqueado en su contrato.
- **Validaciones de creación** (portadas de `contractsv2`): `_users.length == 4`, cantidad de timestamps par, > 0 y ≤ 510; por cuota, vencimiento futuro y desbloqueo ≥ vencimiento (`Aval._validateCuotaDates`). No se valida que las cuotas estén en orden cronológico ni que el monto sea > 0.
- **DoS por gas:** `unlockFunds` itera **todos** los avales. (`onlyByAval`, `unlockAvalFunds` y `getAvalAddress` ya usan los mappings `isAvalAddr` / `avalAddress`.)
- La lógica de desbloqueo **asume que los tokens conservan el valor que tenían al bloquearse** (hay `TODO`s explícitos en `Aval.sol`).
- El **fuzzing / invariant testing** (Foundry, Echidna, Halmos) no está disponible en 0.4.24. Es probablemente el mayor beneficio técnico de la migración, dada la aritmética fiat↔token multi-token de `Aval`.
- **Drift de documentación:** el README documenta `scripts/grant-permission.js`, que **no existe**. (`scripts/upgrade.js` sí existe desde entonces, ver sección 2.5.)

---

## 5. Convenciones de trabajo

- **Todo en español:** código, comentarios, commits, ADRs, respuestas.
- Seguir la [guía de estilo de Solidity](https://docs.soliditylang.org/en/latest/style-guide.html).
- **Orden de métodos:** `external`, `public`, `internal`, `private` — dentro de cada grupo, por relevancia.
- Delegar lógica en librerías siempre que se pueda, para mantener el bytecode reducido (EIP-170).
- Toda funcionalidad expuesta al exterior debe tener **test automático**.
- Las decisiones de arquitectura se registran como **ADR** en `docs/adr/` usando `template.md` (formato MADR).
- **Verificar antes de afirmar** que una dependencia está deprecada, archivada o sin mantenimiento: estado real del repo en GitHub (`archived`, `pushed_at`) y última release en npm. En esta conversación ya se corrigió una afirmación incorrecta al respecto.

## 6. Estado del entorno

- ✅ **`node_modules` está instalado y completo.** El symlink `node_modules/.bin/buidler` resuelve y están presentes `@nomiclabs`, `@aragon` y `@acdi`. Se puede compilar y testear.
- **La instalación se hizo con Node.js v16** (fijado en `.nvmrc`). El stack (Buidler y sus plugins) no funciona con versiones modernas de Node: usar `nvm use` antes de cualquier comando de npm.
- El repo hermano `efem-contract` está disponible localmente en `../efem-contract`.
- Comandos principales: `npm run compile`, `npm test` (red `buidlerevm`), `npm run rsk-regtest:deploy`. Ver README para el detalle por ambiente.
