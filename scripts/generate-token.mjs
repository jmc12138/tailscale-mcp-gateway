#!/usr/bin/env node
import crypto from 'node:crypto';

const bytes = Number(process.argv[2]) || 32;
const safeBytes = Number.isFinite(bytes) && bytes >= 16 && bytes <= 64 ? Math.floor(bytes) : 32;
const token = crypto.randomBytes(safeBytes).toString('hex');
console.log(token);
