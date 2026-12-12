// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Field-level input sanitizers.
 *
 * These REWRITE the value they are given, so call them only on a specific field
 * that is rendered or stored in a context that needs it (e.g. `sanitizeHTML` on
 * a display name). Never apply them to a whole request body: prompts, code,
 * tool schemas and base64 media must reach the handlers unchanged. They are
 * not an injection defense — SQL is parameterized and shell/URL inputs are
 * validated where they are used (egress/safe-fetch for URLs).
 */

import { logger } from './logger.js';

/**
 * Apply a regex replacement repeatedly until the string stops changing.
 *
 * A single-pass replace can be defeated when removing one match causes the
 * characters on either side to join up and form a new match (e.g. "../"
 * removal turning "..././" into "../"). Looping to a fixed point closes
 * that reformation gap. `pattern` must have the global flag set.
 */
function replaceUntilStable(input: string, pattern: RegExp, replacement: string): string {
  let result = input;
  let previous: string;
  do {
    previous = result;
    result = result.replace(pattern, replacement);
  } while (result !== previous);
  return result;
}

// ============================================
// 1. HTML/XSS Sanitization
// ============================================

// Enhanced XSS protection: Remove dangerous protocols and event handlers (case-insensitive)
const JAVASCRIPT_PROTOCOL = /javascript\s*:/gi;
const DANGEROUS_EVENT_HANDLERS = /\bon\w+\s*=/gi; // onerror=, onload=, onclick=, etc.
const HTML_DANGEROUS_TAGS = /<script|<iframe|<object|<embed|<applet/gi;
const HTML_ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#x27;',
  '/': '&#x2F;',
};

/**
 * Sanitize HTML to prevent XSS attacks
 *
 * Strategy:
 * - Strip dangerous tags (script, iframe, etc)
 * - Escape HTML entities
 * - Remove javascript: protocols
 */
export function sanitizeHTML(input: string): string {
  if (typeof input !== 'string') return String(input);

  // 1. Remove javascript: protocol (case-insensitive, handles variations)
  let sanitized = input.replace(JAVASCRIPT_PROTOCOL, '');

  // 2. Remove dangerous event handlers (onerror=, onload=, onclick=, etc.)
  //    Looped to a fixed point: a single pass can leave a new match behind
  //    where two partially-overlapping handler sequences meet.
  sanitized = replaceUntilStable(sanitized, DANGEROUS_EVENT_HANDLERS, '');

  // 3. Remove dangerous HTML tags
  //    Looped to a fixed point for the same reason (e.g. "<<script>" nesting).
  sanitized = replaceUntilStable(sanitized, HTML_DANGEROUS_TAGS, '');

  // 4. Escape HTML entities
  sanitized = sanitized.replace(/[&<>"'\/]/g, (char) => HTML_ENTITIES[char] || char);

  return sanitized;
}

/**
 * Strip ALL HTML tags (aggressive)
 *
 * Implemented as a linear left-to-right scan (find '<', find the next '>',
 * drop that span, repeat) instead of the equivalent /<[^>]*>/g regex.
 * That regex is polynomial-time on adversarial input (many '<' with no
 * closing '>' forces backtracking at every start position) and, being a
 * single non-looped replace, is also flagged as incomplete multi-character
 * sanitization. A manual scan has neither problem while producing the same
 * output for every input (unterminated '<' sequences are left untouched,
 * matching the old regex's behavior when no closing '>' exists).
 */
export function stripHTML(input: string): string {
  if (typeof input !== 'string') return String(input);

  let result = '';
  let i = 0;
  const len = input.length;

  while (i < len) {
    if (input[i] === '<') {
      const close = input.indexOf('>', i + 1);
      if (close === -1) {
        // No closing '>' anywhere after this '<' — leave the remainder as-is.
        result += input.slice(i);
        break;
      }
      i = close + 1;
    } else {
      result += input[i];
      i++;
    }
  }

  return result;
}

// ============================================
// 4. Path Traversal Prevention
// ============================================

/**
 * Sanitize file path to prevent traversal attacks
 *
 * Removes:
 * - ../ (directory traversal)
 * - Absolute paths
 * - Null bytes
 * - Windows drive letters
 */
export function sanitizeFilePath(input: string): string {
  if (typeof input !== 'string') return String(input);

  // 1. Remove null bytes
  let sanitized = input.replace(/\0/g, '');

  // 2. Remove ../ and ..\
  //    Looped to a fixed point: a single pass on e.g. "..././" removes the
  //    middle "../" and leaves the outer characters rejoined into a new
  //    "../", so one pass is not enough to fully neutralize it.
  sanitized = replaceUntilStable(sanitized, /\.\.[/\\]/g, '');

  // 3. Remove leading / or \ (no absolute paths)
  sanitized = sanitized.replace(/^[/\\]+/, '');

  // 4. Remove Windows drive letters (C:\)
  sanitized = sanitized.replace(/^[a-zA-Z]:[/\\]/, '');

  // 5. Normalize separators
  sanitized = sanitized.replace(/[\\]/g, '/');

  // 6. Remove multiple slashes
  sanitized = sanitized.replace(/\/+/g, '/');

  return sanitized;
}

/**
 * Validate path is within allowed base directory
 */
export function validatePathWithinBase(path: string, baseDir: string): boolean {
  const sanitizedPath = sanitizeFilePath(path);
  const fullPath = `${baseDir}/${sanitizedPath}`;

  // Check it doesn't escape base directory
  const normalized = fullPath.replace(/\/+/g, '/');
  return normalized.startsWith(baseDir);
}

// ============================================
// 6. Unicode Normalization
// ============================================

/**
 * Normalize Unicode to prevent homograph/confusable attacks
 *
 * Example: "аdmin" (Cyrillic 'a') → "admin" (Latin 'a') or rejected
 */
export function normalizeUnicode(input: string): string {
  if (typeof input !== 'string') return String(input);

  // NFC normalization (Canonical Decomposition + Canonical Composition)
  const normalized = input.normalize('NFC');

  // Remove zero-width characters (invisible characters)
  const cleaned = normalized.replace(/[\u200B-\u200D\uFEFF]/g, '');

  return cleaned;
}

/**
 * Detect dangerous Unicode (homograph attacks)
 */
export function detectDangerousUnicode(input: string): boolean {
  // Detect mixed scripts (Latin + Cyrillic)
  const hasCyrillic = /[\u0400-\u04FF]/.test(input);
  const hasLatin = /[a-zA-Z]/.test(input);

  if (hasCyrillic && hasLatin) {
    return true; // Mixed scripts (suspicious)
  }

  // Detect zero-width characters
  if (/[\u200B-\u200D\uFEFF]/.test(input)) {
    return true;
  }

  return false;
}

// ============================================
// 7. Whitespace Normalization
// ============================================

/**
 * Normalize whitespace
 * - Trim leading/trailing
 * - Collapse multiple spaces
 * - Remove control characters
 */
export function normalizeWhitespace(input: string): string {
  if (typeof input !== 'string') return String(input);

  // 1. Remove control characters (except \n, \r, \t)
  let normalized = input.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  normalized = normalized.replace(/\x7F/g, ''); // DEL character

  // 2. Normalize line endings
  normalized = normalized.replace(/\r\n/g, '\n');

  // 3. Collapse multiple spaces
  normalized = normalized.replace(/  +/g, ' ');

  // 4. Trim
  normalized = normalized.trim();

  return normalized;
}

// ============================================
// 8. Email Sanitization
// ============================================

const EMAIL_PATTERN =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

/**
 * Sanitize and validate email address
 */
export function sanitizeEmail(email: string): string {
  if (typeof email !== 'string') throw new Error('Email must be a string');

  // 1. Trim and lowercase
  let sanitized = email.trim().toLowerCase();

  // 2. Remove comments (RFC 5322 - not commonly used, remove for security)
  sanitized = sanitized.replace(/\(.*?\)/g, '');

  // 3. Max length (RFC 5321)
  if (sanitized.length > 320) {
    throw new Error('Email too long (max 320 chars)');
  }

  // 4. Validate pattern
  if (!EMAIL_PATTERN.test(sanitized)) {
    throw new Error('Invalid email format');
  }

  return sanitized;
}

// ============================================
// 10. Phone Number Sanitization
// ============================================

/**
 * Sanitize phone number (E.164 format)
 */
export function sanitizePhoneNumber(phone: string): string {
  if (typeof phone !== 'string') throw new Error('Phone must be a string');

  // Remove all non-digit characters
  const digits = phone.replace(/\D/g, '');

  // Validate length (E.164: max 15 digits)
  if (digits.length < 10 || digits.length > 15) {
    throw new Error('Invalid phone number length');
  }

  // Return with + prefix (E.164)
  return `+${digits}`;
}

// ============================================
// Generic Sanitizer
// ============================================

export interface SanitizeOptions {
  stripHTML?: boolean;
  normalizeUnicode?: boolean;
  normalizeWhitespace?: boolean;
  maxLength?: number;
  allowedChars?: RegExp;
}

/**
 * Generic sanitizer with multiple options
 */
export function sanitizeInput(input: string, options: SanitizeOptions = {}): string {
  if (typeof input !== 'string') return String(input);

  let sanitized = input;

  // Max length check (first, for performance)
  if (options.maxLength && sanitized.length > options.maxLength) {
    sanitized = sanitized.substring(0, options.maxLength);
    logger.warn(
      {
        originalLength: input.length,
        maxLength: options.maxLength,
      },
      'Input truncated to max length'
    );
  }

  // Unicode normalization
  if (options.normalizeUnicode !== false) {
    sanitized = normalizeUnicode(sanitized);
  }

  // Whitespace normalization
  if (options.normalizeWhitespace !== false) {
    sanitized = normalizeWhitespace(sanitized);
  }

  // HTML stripping
  if (options.stripHTML) {
    sanitized = stripHTML(sanitized);
  }

  // Allowed chars validation
  if (options.allowedChars && !options.allowedChars.test(sanitized)) {
    throw new Error('Input contains disallowed characters');
  }

  return sanitized;
}
