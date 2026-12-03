#!/usr/bin/env node
// Importa colaboradores e unidades produtivas a partir da planilha "Usuários X Setor".
// Colunas usadas: "Nome", "Usuários" (e-mail) e "Unidade". Setor e Perfil são ignorados:
// todos entram com papel "user", e os papéis são ajustados depois pela tela de usuários.
//
// Uso: node --env-file=.env scripts/importUsers.mjs --file <planilha.xls> [--apply --senhas <arquivo.csv>]
// Sem --apply roda em dry-run: só mostra o relatório. Rodar de novo é seguro:
// unidades são casadas pelo nome e e-mails já cadastrados são pulados sem alteração.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const REQUIRED_COLUMNS = { full_name: 'Nome', email: 'Usuários', unit_name: 'Unidade' };
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/;

const collapseSpaces = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const unitKey = (name) => collapseSpaces(name).toLocaleLowerCase('pt-BR');

const findColumns = (header) => {
  const normalizedHeader = header.map(unitKey);
  return Object.fromEntries(Object.entries(REQUIRED_COLUMNS).map(([field, label]) => {
    const index = normalizedHeader.indexOf(unitKey(label));
    if (index < 0) throw new Error(`Coluna obrigatória não encontrada: ${label}`);
    return [field, index];
  }));
};

const validateRecord = (record) => {
  if (!record.full_name) return 'Nome vazio.';
  if (!EMAIL_PATTERN.test(record.email)) return `E-mail inválido: "${record.email}"`;
  if (!record.unit_name) return 'Unidade vazia.';
  return null;
};

/** rows: linhas da planilha (array de arrays), a primeira é o cabeçalho. */
export const parseUserSheet = (rows) => {
  const [header = [], ...dataRows] = rows;
  const columns = findColumns(header);
  const users = [];
  const errors = [];
  const lineByEmail = new Map();

  dataRows.forEach((cells, index) => {
    const line = index + 2; // linha 1 é o cabeçalho
    if (cells.every((cell) => collapseSpaces(cell) === '')) return;

    const record = {
      line,
      full_name: collapseSpaces(cells[columns.full_name]),
      email: collapseSpaces(cells[columns.email]).toLowerCase(),
      unit_name: collapseSpaces(cells[columns.unit_name]),
    };

    const error = validateRecord(record);
    if (error) {
      errors.push({ line, message: error });
      return;
    }
    if (lineByEmail.has(record.email)) {
      errors.push({ line, message: `E-mail repetido na planilha (já na linha ${lineByEmail.get(record.email)}): ${record.email}` });
      return;
    }

    lineByEmail.set(record.email, line);
    users.push(record);
  });

  return { users, errors };
};

const planImport = async (prisma, users) => {
  const existingUnits = await prisma.productiveUnit.findMany({ select: { id: true, name: true } });
  const existingByKey = new Map(existingUnits.map((unit) => [unitKey(unit.name), unit]));

  const unitsToCreate = new Map(); // key → nome como aparece na primeira ocorrência
  const unitsExisting = new Set();
  for (const { unit_name: name } of users) {
    const key = unitKey(name);
    if (existingByKey.has(key)) unitsExisting.add(existingByKey.get(key).name);
    else if (!unitsToCreate.has(key)) unitsToCreate.set(key, name);
  }

  const existingEmails = new Set((await prisma.user.findMany({
    where: { email: { in: users.map((user) => user.email) } },
    select: { email: true },
  })).map((user) => user.email));

  return {
    unitIdByKey: new Map([...existingByKey].map(([key, unit]) => [key, unit.id])),
    unitNameByKey: new Map([...[...existingByKey].map(([key, unit]) => [key, unit.name]), ...unitsToCreate]),
    unitsToCreate,
    unitsExisting: [...unitsExisting],
    usersToCreate: users.filter((user) => !existingEmails.has(user.email)),
    usersSkipped: users.filter((user) => existingEmails.has(user.email)).map((user) => user.email),
  };
};

const applyImport = async ({ prisma, plan, generatePassword, hashPassword }) => {
  // Hash fora da transação: scrypt é lento e a transação tem timeout.
  const credentials = await Promise.all(plan.usersToCreate.map(async (user) => {
    const temporaryPassword = generatePassword();
    return { user, temporaryPassword, passwordHash: await hashPassword(temporaryPassword) };
  }));

  await prisma.$transaction(async (tx) => {
    const unitIdByKey = new Map(plan.unitIdByKey);
    for (const [key, name] of plan.unitsToCreate) {
      const id = crypto.randomUUID().slice(0, 8);
      await tx.productiveUnit.create({ data: { id, name } });
      unitIdByKey.set(key, id);
    }

    for (const { user, passwordHash } of credentials) {
      await tx.user.create({
        data: {
          id: crypto.randomUUID(),
          email: user.email,
          password_hash: passwordHash,
          full_name: user.full_name,
          role: 'user',
          productive_unit_id: unitIdByKey.get(unitKey(user.unit_name)),
          email_verified: false,
          is_active: true,
          must_change_password: true,
        },
      });
    }
  }, { maxWait: 10_000, timeout: 60_000 });

  return credentials.map(({ user, temporaryPassword }) => ({
    email: user.email,
    full_name: user.full_name,
    // Nome como ficou gravado no banco, não a grafia daquela linha da planilha.
    unit_name: plan.unitNameByKey.get(unitKey(user.unit_name)),
    temporary_password: temporaryPassword,
  }));
};

export const importUsers = async ({ prisma, users, apply, generatePassword, hashPassword }) => {
  const plan = await planImport(prisma, users);
  const hash = hashPassword ?? (await import('../server/auth/crypto.mjs')).hashPassword;
  const createdCredentials = apply
    ? await applyImport({ prisma, plan, generatePassword, hashPassword: hash })
    : [];

  return {
    unitsToCreate: [...plan.unitsToCreate.values()],
    unitsExisting: plan.unitsExisting,
    usersToCreate: plan.usersToCreate,
    usersSkipped: plan.usersSkipped,
    createdCredentials,
  };
};

const csvField = (value) => {
  const text = String(value ?? '');
  // Evita que o Excel interprete o conteúdo como fórmula ao abrir o CSV.
  const safe = CSV_FORMULA_PREFIX.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
};

export const toPasswordsCsv = (credentials) => [
  'email,nome,unidade,senha_temporaria',
  ...credentials.map((c) => [c.email, c.full_name, c.unit_name, c.temporary_password].map(csvField).join(',')),
  '',
].join('\n');

/** Grava com permissão só do dono; 'wx' falha se o arquivo já existir. */
export const writePasswordsCsv = (file, content) => {
  fs.writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
};

const parseArgs = (argv) => {
  const valueOf = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  return { file: valueOf('--file'), passwordsFile: valueOf('--senhas'), apply: argv.includes('--apply') };
};

const USAGE = 'Uso: node --env-file=.env scripts/importUsers.mjs --file <planilha.xls> [--apply --senhas <arquivo.csv>]';

const printReport = (report, errors) => {
  console.log(`Unidades a criar (${report.unitsToCreate.length}): ${report.unitsToCreate.join(', ') || '—'}`);
  console.log(`Unidades já existentes (${report.unitsExisting.length}): ${report.unitsExisting.join(', ') || '—'}`);
  console.log(`Usuários a criar: ${report.usersToCreate.length}`);
  console.log(`Usuários já cadastrados (pulados): ${report.usersSkipped.length}`);
  report.usersSkipped.forEach((email) => console.log(`  pulado: ${email}`));
  console.log(`Linhas com erro (não importadas): ${errors.length}`);
  errors.forEach(({ line, message }) => console.log(`  linha ${line}: ${message}`));
};

const main = async () => {
  const { file, passwordsFile, apply } = parseArgs(process.argv.slice(2));
  if (!file || !fs.existsSync(file)) throw new Error(USAGE);
  if (apply && !passwordsFile) throw new Error(`--apply exige --senhas <arquivo.csv>.\n${USAGE}`);
  if (apply && fs.existsSync(passwordsFile)) throw new Error(`O arquivo de senhas já existe, escolha outro: ${passwordsFile}`);

  // O build ESM do xlsx não acessa o disco: lemos o arquivo e passamos o buffer.
  const XLSX = await import('xlsx');
  const workbook = XLSX.read(fs.readFileSync(file), { type: 'buffer' });
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, defval: '' });
  const { users, errors } = parseUserSheet(rows);

  const { prisma } = await import('../server/shared/db/prisma.mjs');
  const { generateTemporaryPassword } = await import('../server/auth/crypto.mjs');
  console.log(apply ? 'Modo --apply: gravando no banco.' : 'Dry-run: nada será alterado.');
  try {
    const report = await importUsers({ prisma, users, apply, generatePassword: generateTemporaryPassword });
    printReport(report, errors);
    if (apply && report.createdCredentials.length === 0) console.log('Nenhum usuário novo: arquivo de senhas não gerado.');
    if (apply && report.createdCredentials.length > 0) {
      writePasswordsCsv(passwordsFile, toPasswordsCsv(report.createdCredentials));
      console.log(`${report.createdCredentials.length} usuários criados. Senhas temporárias em: ${passwordsFile}`);
    }
  } finally {
    await prisma.$disconnect();
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
