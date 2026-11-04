/**
 * Mide el tamaño del bytecode desplegado de cada contrato compilado y lo
 * compara contra el límite de EIP-170 (24576 bytes).
 *
 * Uso: node scripts/bytecode-size.js [filtro]
 *
 * El filtro opcional limita la salida a los contratos cuyo nombre lo contenga,
 * por ejemplo: node scripts/bytecode-size.js Aval
 */
const fs = require('fs');
const path = require('path');

// Límite de tamaño de bytecode desplegado impuesto por EIP-170.
const EIP170_LIMIT = 24576;

const artifactsDir = path.join(__dirname, '..', 'artifacts');
const contractsDir = path.join(__dirname, '..', 'contracts');
const filtro = process.argv[2];

/**
 * Advierte si algún contrato fuente es más nuevo que su artifact, ya que en ese
 * caso los tamaños medidos corresponden a una compilación anterior.
 */
function verificarArtifactsActualizados() {
    const desactualizados = fs.readdirSync(contractsDir)
        .filter(file => file.endsWith('.sol'))
        .filter(file => {
            const artifact = path.join(artifactsDir, file.replace('.sol', '.json'));
            if (!fs.existsSync(artifact)) return false;
            return fs.statSync(path.join(contractsDir, file)).mtimeMs >
                fs.statSync(artifact).mtimeMs;
        });

    if (desactualizados.length > 0) {
        console.log(
            `\n  Los artifacts están desactualizados respecto de ` +
            `${desactualizados.join(', ')}.\n  Ejecutar npm run compile para medir ` +
            `el bytecode actual.\n`);
    }
}

const contratos = fs.readdirSync(artifactsDir)
    .filter(file => file.endsWith('.json'))
    .map(file => {
        const artifact = JSON.parse(
            fs.readFileSync(path.join(artifactsDir, file), 'utf8'));
        // El bytecode desplegado es el que cuenta para EIP-170; el bytecode de
        // creación incluye además el constructor y sus argumentos.
        const deployedBytecode = artifact.deployedBytecode || '0x';
        return {
            name: artifact.contractName || path.basename(file, '.json'),
            // Se descuenta el prefijo 0x y se cuentan dos caracteres por byte.
            size: Math.floor((deployedBytecode.length - 2) / 2)
        };
    })
    .filter(contrato => contrato.size > 0)
    .filter(contrato => !filtro || contrato.name.includes(filtro))
    .sort((a, b) => b.size - a.size);

if (contratos.length === 0) {
    console.log('No se encontraron contratos compilados. Ejecutar npm run compile.');
    process.exit(0);
}

verificarArtifactsActualizados();

const anchoNombre = Math.max(...contratos.map(contrato => contrato.name.length));

for (const contrato of contratos) {
    const libre = EIP170_LIMIT - contrato.size;
    const porcentaje = (contrato.size / EIP170_LIMIT * 100).toFixed(1);
    const estado = libre < 0 ? 'EXCEDE EIP-170' : `${libre} bytes libres`;
    console.log(
        `${contrato.name.padEnd(anchoNombre)}  ` +
        `${String(contrato.size).padStart(6)} bytes  ` +
        `${porcentaje.padStart(5)}%  ${estado}`);
}
