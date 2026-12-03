// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../server/shared/db/prisma.mjs';
import { verifyPassword } from '../server/auth/crypto.mjs';
import { resetDatabase } from '../server/test/db.mjs';
import { createTestUser } from '../server/test/fixtures.mjs';
import { importUsers, parseUserSheet, toPasswordsCsv, writePasswordsCsv } from './importUsers.mjs';

const HEADER = ['Id', ' Nome', 'Usuários', 'Unidade', 'Setor', 'Perfil'];

const row = (name, email, unit) => ['uuid-qualquer', name, email, unit, 'Coleta', 'Biomédico'];

describe('parseUserSheet', () => {
  it('lê nome, e-mail e unidade pelas colunas do cabeçalho, normalizando espaços e caixa', () => {
    const result = parseUserSheet([
      HEADER,
      row('  Ana   Souza ', ' Ana.Souza@LabVW.com.br ', ' Área Técnica 2 '),
    ]);

    expect(result.errors).toEqual([]);
    expect(result.users).toEqual([
      { line: 2, full_name: 'Ana Souza', email: 'ana.souza@labvw.com.br', unit_name: 'Área Técnica 2' },
    ]);
  });

  it('ignora linhas totalmente vazias', () => {
    const result = parseUserSheet([HEADER, ['', '', '', '', '', ''], row('Ana', 'ana@x.com', 'HC')]);

    expect(result.users).toHaveLength(1);
    expect(result.errors).toEqual([]);
  });

  it('aponta a linha da planilha de cada registro inválido e não o importa', () => {
    const result = parseUserSheet([
      HEADER,
      row('', 'sem.nome@x.com', 'HC'),
      row('Sem Email', '', 'HC'),
      row('Email Ruim', 'nao-e-email', 'HC'),
      row('Sem Unidade', 'sem.unidade@x.com', ''),
      row('Ok', 'ok@x.com', 'HC'),
    ]);

    expect(result.users.map((user) => user.email)).toEqual(['ok@x.com']);
    expect(result.errors).toEqual([
      { line: 2, message: 'Nome vazio.' },
      { line: 3, message: 'E-mail inválido: ""' },
      { line: 4, message: 'E-mail inválido: "nao-e-email"' },
      { line: 5, message: 'Unidade vazia.' },
    ]);
  });

  it('rejeita e-mail repetido na planilha, mantendo só a primeira ocorrência', () => {
    const result = parseUserSheet([HEADER, row('Ana', 'ana@x.com', 'HC'), row('Ana 2', 'ANA@x.com', 'Prime')]);

    expect(result.users).toEqual([{ line: 2, full_name: 'Ana', email: 'ana@x.com', unit_name: 'HC' }]);
    expect(result.errors).toEqual([{ line: 3, message: 'E-mail repetido na planilha (já na linha 2): ana@x.com' }]);
  });

  it('falha com mensagem clara quando falta uma coluna obrigatória', () => {
    expect(() => parseUserSheet([['Id', 'Nome', 'Unidade'], ['1', 'Ana', 'HC']]))
      .toThrow('Coluna obrigatória não encontrada: Usuários');
  });
});

describe('importUsers', () => {
  const users = [
    { line: 2, full_name: 'Ana Souza', email: 'ana@labvw.com.br', unit_name: 'Área Técnica 2' },
    { line: 3, full_name: 'Bruno Lima', email: 'bruno@labvw.com.br', unit_name: 'HC' },
    { line: 4, full_name: 'Carla Dias', email: 'carla@labvw.com.br', unit_name: 'área técnica 2' },
  ];
  let passwordCounter;
  const generatePassword = () => `Senha-${++passwordCounter}`;

  beforeEach(async () => {
    await resetDatabase();
    passwordCounter = 0;
  });

  it('em dry-run relata o que seria criado sem gravar nada', async () => {
    const report = await importUsers({ prisma, users, apply: false, generatePassword });

    expect(report.unitsToCreate).toEqual(['Área Técnica 2', 'HC']);
    expect(report.unitsExisting).toEqual([]);
    expect(report.usersToCreate.map((user) => user.email)).toEqual(['ana@labvw.com.br', 'bruno@labvw.com.br', 'carla@labvw.com.br']);
    expect(report.usersSkipped).toEqual([]);
    expect(report.createdCredentials).toEqual([]);
    expect(await prisma.productiveUnit.count()).toBe(0);
    expect(await prisma.user.count()).toBe(0);
  });

  it('com apply cria unidades e usuários como "user", com senha temporária de troca obrigatória', async () => {
    const report = await importUsers({ prisma, users, apply: true, generatePassword });

    const units = await prisma.productiveUnit.findMany({ orderBy: { name: 'asc' } });
    expect(units.map((unit) => unit.name).sort()).toEqual(['HC', 'Área Técnica 2'].sort());

    const ana = await prisma.user.findUnique({ where: { email: 'ana@labvw.com.br' }, include: { productive_unit: true } });
    expect(ana).toMatchObject({
      full_name: 'Ana Souza',
      role: 'user',
      is_active: true,
      must_change_password: true,
      email_verified: false,
    });
    expect(ana.productive_unit.name).toBe('Área Técnica 2');

    // Unidade casada sem diferenciar maiúsculas: Carla cai na mesma unidade da Ana.
    const carla = await prisma.user.findUnique({ where: { email: 'carla@labvw.com.br' } });
    expect(carla.productive_unit_id).toBe(ana.productive_unit_id);

    expect(report.createdCredentials).toEqual([
      { email: 'ana@labvw.com.br', full_name: 'Ana Souza', unit_name: 'Área Técnica 2', temporary_password: 'Senha-1' },
      { email: 'bruno@labvw.com.br', full_name: 'Bruno Lima', unit_name: 'HC', temporary_password: 'Senha-2' },
      { email: 'carla@labvw.com.br', full_name: 'Carla Dias', unit_name: 'Área Técnica 2', temporary_password: 'Senha-3' },
    ]);
    expect(await verifyPassword('Senha-1', ana.password_hash)).toBe(true);
  });

  it('reaproveita unidades existentes e pula usuários já cadastrados sem alterá-los', async () => {
    await prisma.productiveUnit.create({ data: { id: 'hc', name: 'HC' } });
    await createTestUser({ email: 'bruno@labvw.com.br', full_name: 'Bruno Antigo', role: 'supervisor', productive_unit_id: null });

    const report = await importUsers({ prisma, users, apply: true, generatePassword });

    expect(report.unitsExisting).toEqual(['HC']);
    expect(report.unitsToCreate).toEqual(['Área Técnica 2']);
    expect(report.usersSkipped).toEqual(['bruno@labvw.com.br']);
    expect(report.createdCredentials.map((credential) => credential.email)).toEqual(['ana@labvw.com.br', 'carla@labvw.com.br']);

    const bruno = await prisma.user.findUnique({ where: { email: 'bruno@labvw.com.br' } });
    expect(bruno).toMatchObject({ full_name: 'Bruno Antigo', role: 'supervisor', productive_unit_id: null });
    expect(await prisma.productiveUnit.count()).toBe(2);
  });

  it('é idempotente: rodar de novo não cria nada', async () => {
    await importUsers({ prisma, users, apply: true, generatePassword });
    const second = await importUsers({ prisma, users, apply: true, generatePassword });

    expect(second.unitsToCreate).toEqual([]);
    expect(second.usersToCreate).toEqual([]);
    expect(second.usersSkipped).toHaveLength(3);
    expect(second.createdCredentials).toEqual([]);
    expect(await prisma.user.count()).toBe(3);
    expect(await prisma.productiveUnit.count()).toBe(2);
  });
});

describe('arquivo de senhas', () => {
  let dir;

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'labquest-senhas-'));
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('gera CSV com cabeçalho, aspas escapadas e neutraliza fórmulas', () => {
    const csv = toPasswordsCsv([
      { email: 'a@x.com', full_name: 'Ana "Aninha"', unit_name: 'HC', temporary_password: 'abc' },
      { email: 'b@x.com', full_name: '=HYPERLINK("x")', unit_name: 'Prime', temporary_password: 'def' },
    ]);

    expect(csv).toBe([
      'email,nome,unidade,senha_temporaria',
      '"a@x.com","Ana ""Aninha""","HC","abc"',
      '"b@x.com","\'=HYPERLINK(""x"")","Prime","def"',
      '',
    ].join('\n'));
  });

  it('grava só para o dono e se recusa a sobrescrever um arquivo existente', async () => {
    const file = path.join(dir, 'senhas.csv');
    writePasswordsCsv(file, 'conteudo');

    expect(fs.readFileSync(file, 'utf8')).toBe('conteudo');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(() => writePasswordsCsv(file, 'outro')).toThrow(/EEXIST/);
  });
});
