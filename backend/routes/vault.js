const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const { getDb, toBool } = require('../config/database');

const GENERIC_VALUE_LABEL = 'Value';

// AES-256-GCM encryption using API_KEY as seed
const ENCRYPTION_KEY = (() => {
  const seed = process.env.API_KEY || process.env.VAULT_SECRET || 'default-vault-secret-change-me';
  return crypto.createHash('sha256').update(seed).digest(); // 32 bytes
})();

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

function decrypt(data) {
  const buf = Buffer.from(data, 'base64');
  const iv = buf.slice(0, 12);
  const tag = buf.slice(12, 28);
  const encrypted = buf.slice(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  decipher.setAuthTag(tag);
  return decipher.update(encrypted) + decipher.final('utf8');
}

function normalizeStoredValues(rawValue) {
  try {
    const parsed = JSON.parse(rawValue);
    if (Array.isArray(parsed)) {
      const values = parsed
        .map(item => ({
          label: typeof item?.label === 'string' && item.label.trim() ? item.label.trim() : GENERIC_VALUE_LABEL,
          value: typeof item?.value === 'string' ? item.value : item?.value == null ? '' : String(item.value),
        }))
        .filter(item => item.value.trim());
      if (values.length) return values;
    }
  } catch {}

  return [{ label: GENERIC_VALUE_LABEL, value: typeof rawValue === 'string' ? rawValue : String(rawValue || '') }];
}

function getStoredValues(entry) {
  return normalizeStoredValues(decrypt(entry.value_encrypted));
}

function normalizeInputValues(body = {}) {
  const sourceValues = Array.isArray(body.values)
    ? body.values
    : typeof body.value === 'string'
      ? [{ label: GENERIC_VALUE_LABEL, value: body.value }]
      : [];

  return sourceValues
    .map(item => ({
      label: typeof item?.label === 'string' ? item.label.trim() : '',
      value: typeof item?.value === 'string' ? item.value : item?.value == null ? '' : String(item.value),
    }))
    .filter(item => item.value.trim())
    .map(item => ({
      label: item.label || GENERIC_VALUE_LABEL,
      value: item.value,
    }));
}

function getValuesCount(entry) {
  try {
    return getStoredValues(entry).length;
  } catch {
    return 0;
  }
}

function formatEntry(e) {
  return {
    id: e.id,
    name: e.name,
    label: e.label,
    description: e.description,
    type: e.type,
    is_favorite: toBool(e.is_favorite),
    created_at: e.created_at,
    updated_at: e.updated_at,
    values_count: getValuesCount(e),
    value: null,
  };
}

// GET /vault — list (never returns values)
router.get('/', async (req, res) => {
  try {
    const db = getDb();
    const { search, type, favorite, sort = 'updated_at', order = 'desc' } = req.query;
    let q = db('vault').whereNull('deleted_at');
    if (search) q = q.where(b => b.where('label', 'like', `%${search}%`).orWhere('name', 'like', `%${search}%`).orWhere('description', 'like', `%${search}%`));
    if (type) q = q.where({ type });
    if (favorite === 'true') q = q.where('is_favorite', 1);
    const rows = await q.orderBy(sort === 'label' ? 'label' : 'updated_at', order === 'asc' ? 'asc' : 'desc');
    const [{ count }] = await db('vault').whereNull('deleted_at').count('id as count');
    res.json({ data: rows.map(e => formatEntry(e)), total: parseInt(count) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /vault/:id/reveal — returns decrypted values
router.get('/:id/reveal', async (req, res) => {
  try {
    const db = getDb();
    const entry = await db('vault').where({ id: req.params.id }).whereNull('deleted_at').first();
    if (!entry) return res.status(404).json({ error: 'Entry not found' });
    try {
      res.json({ values: getStoredValues(entry) });
    } catch (decryptErr) {
      // Auth tag mismatch — entry was encrypted with a different key (e.g. API_KEY changed)
      return res.status(422).json({ error: 'Could not decrypt entry — it may have been encrypted with a different key' });
    }
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /vault
router.post('/', async (req, res) => {
  try {
    const db = getDb();
    const { label, name, description, type = 'secret' } = req.body;
    const values = normalizeInputValues(req.body);
    if (!label || !label.trim()) return res.status(400).json({ error: 'Label is required' });
    if (!values.length) return res.status(400).json({ error: 'At least one value is required' });

    const normalizedName = (name || label).toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    const existing = await db('vault').where({ name: normalizedName }).whereNull('deleted_at').first();
    if (existing) return res.status(409).json({ error: `Variable name "${normalizedName}" already exists` });

    const now = new Date().toISOString();
    const id = uuidv4();
    await db('vault').insert({
      id,
      name: normalizedName,
      label: label.trim(),
      value_encrypted: encrypt(JSON.stringify(values)),
      description,
      type,
      is_favorite: 0,
      created_at: now,
      updated_at: now,
    });
    const entry = await db('vault').where({ id }).first();
    res.status(201).json(formatEntry(entry));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /vault/:id
router.put('/:id', async (req, res) => {
  try {
    const db = getDb();
    const existing = await db('vault').where({ id: req.params.id }).whereNull('deleted_at').first();
    if (!existing) return res.status(404).json({ error: 'Entry not found' });

    const { label, name, description, type } = req.body;
    const updates = { updated_at: new Date().toISOString() };

    if (label !== undefined) {
      if (!String(label).trim()) return res.status(400).json({ error: 'Label is required' });
      updates.label = String(label).trim();
    }

    if (name !== undefined) {
      const normalizedName = String(name).toUpperCase().replace(/[^A-Z0-9_]/g, '_');
      const duplicate = await db('vault').where({ name: normalizedName }).whereNull('deleted_at').whereNot({ id: req.params.id }).first();
      if (duplicate) return res.status(409).json({ error: `Variable name "${normalizedName}" already exists` });
      updates.name = normalizedName;
    }

    if (req.body.values !== undefined || req.body.value !== undefined) {
      const values = normalizeInputValues(req.body);
      if (!values.length) return res.status(400).json({ error: 'At least one value is required' });
      updates.value_encrypted = encrypt(JSON.stringify(values));
    }

    if (description !== undefined) updates.description = description;
    if (type !== undefined) updates.type = type;

    await db('vault').where({ id: req.params.id }).update(updates);
    const entry = await db('vault').where({ id: req.params.id }).first();
    res.json(formatEntry(entry));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH /vault/:id/favorite
router.patch('/:id/favorite', async (req, res) => {
  try {
    const db = getDb();
    const entry = await db('vault').where({ id: req.params.id }).first();
    if (!entry) return res.status(404).json({ error: 'Entry not found' });
    await db('vault').where({ id: req.params.id }).update({ is_favorite: entry.is_favorite ? 0 : 1, updated_at: new Date().toISOString() });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /vault/:id
router.delete('/:id', async (req, res) => {
  try {
    const db = getDb();
    await db('vault').where({ id: req.params.id }).update({ deleted_at: new Date().toISOString() });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /vault/resolve — resolves {{VAR_NAME}} in a given text
router.post('/resolve', async (req, res) => {
  try {
    const db = getDb();
    const { text } = req.body;
    if (!text) return res.json({ resolved: text });
    const vars = [...text.matchAll(/\{\{([A-Z0-9_]+)\}\}/g)].map(m => m[1]);
    if (!vars.length) return res.json({ resolved: text });
    const entries = await db('vault').whereIn('name', vars).whereNull('deleted_at');
    let resolved = text;
    for (const entry of entries) {
      const [firstValue] = getStoredValues(entry);
      resolved = resolved.replaceAll(`{{${entry.name}}}`, firstValue?.value || '');
    }
    res.json({ resolved });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
