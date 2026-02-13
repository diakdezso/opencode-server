#!/usr/bin/env npx ts-node
/**
 * CLI tool to manage API keys for opencode-phone server.
 *
 * Usage:
 *   npx ts-node src/keygen.ts generate <name>    — create a new key
 *   npx ts-node src/keygen.ts list                — list all keys
 *   npx ts-node src/keygen.ts revoke <id>         — revoke a key
 *   npx ts-node src/keygen.ts init                — create admin key + keys file
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { randomUUID } from 'crypto';
import { dirname } from 'path';

interface ApiKey {
  id: string;
  key: string;
  name: string;
  created: string;
  lastUsed?: string;
  active: boolean;
}

const KEYS_FILE = process.env.KEYS_FILE || './data/keys.json';

function ensureDir() {
  const dir = dirname(KEYS_FILE);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function loadKeys(): ApiKey[] {
  if (existsSync(KEYS_FILE)) {
    return JSON.parse(readFileSync(KEYS_FILE, 'utf-8'));
  }
  return [];
}

function saveKeys(keys: ApiKey[]) {
  ensureDir();
  writeFileSync(KEYS_FILE, JSON.stringify(keys, null, 2));
}

function generateKey(name: string): ApiKey {
  return {
    id: randomUUID(),
    key: `oc_${randomUUID().replace(/-/g, '')}`,
    name,
    created: new Date().toISOString(),
    active: true,
  };
}

const [, , command, ...args] = process.argv;

switch (command) {
  case 'init': {
    if (existsSync(KEYS_FILE)) {
      console.log('Keys file already exists:', KEYS_FILE);
      const keys = loadKeys();
      console.log(`Contains ${keys.length} key(s)`);
      break;
    }
    const admin = generateKey('admin');
    saveKeys([admin]);
    console.log('\n✅ Keys file created:', KEYS_FILE);
    console.log('\n🔑 Admin key (save this!):\n');
    console.log(`   Name:  ${admin.name}`);
    console.log(`   Key:   ${admin.key}`);
    console.log(`   ID:    ${admin.id}`);
    console.log('\n   Use this key to manage other keys via the /keys API.');
    console.log('   Set it as API_KEY in your .env or use the /keys endpoint.\n');
    break;
  }

  case 'generate': {
    const name = args[0] || `client-${Date.now()}`;
    const keys = loadKeys();
    const newKey = generateKey(name);
    keys.push(newKey);
    saveKeys(keys);
    console.log('\n✅ New API key generated:\n');
    console.log(`   Name:  ${newKey.name}`);
    console.log(`   Key:   ${newKey.key}`);
    console.log(`   ID:    ${newKey.id}`);
    console.log('\n   Share this key with the mobile client.');
    console.log('   ⚠  This is the only time the full key is shown!\n');
    break;
  }

  case 'list': {
    const keys = loadKeys();
    if (keys.length === 0) {
      console.log('No keys found. Run `init` first.');
      break;
    }
    console.log('\nAPI Keys:\n');
    console.log('  ID                                    Name             Active  Preview          Last Used');
    console.log('  ' + '─'.repeat(100));
    for (const k of keys) {
      const preview = k.key.substring(0, 12) + '...';
      console.log(
        `  ${k.id}  ${k.name.padEnd(15)}  ${k.active ? '✓     ' : '✗     '}  ${preview.padEnd(15)}  ${k.lastUsed || 'never'}`
      );
    }
    console.log('');
    break;
  }

  case 'revoke': {
    const id = args[0];
    if (!id) {
      console.error('Usage: revoke <key-id>');
      process.exit(1);
    }
    const keys = loadKeys();
    const key = keys.find(k => k.id === id);
    if (!key) {
      console.error('Key not found:', id);
      process.exit(1);
    }
    key.active = false;
    saveKeys(keys);
    console.log(`\n✅ Key revoked: ${key.name} (${key.id})\n`);
    break;
  }

  default:
    console.log(`
opencode-phone Key Manager

Usage:
  npx ts-node src/keygen.ts init              Create keys file with admin key
  npx ts-node src/keygen.ts generate <name>   Generate a new client key
  npx ts-node src/keygen.ts list              List all keys
  npx ts-node src/keygen.ts revoke <id>       Revoke a key
`);
}

