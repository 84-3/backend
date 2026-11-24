"use strict";

/**
 * Supabase / PostgREST client.
 *
 * The dashboard used to talk to Turso over @libsql/client. It now talks to the
 * same Supabase project the Roblox script writes to, so analytics and sync data
 * live in one place.
 *
 * Configuration:
 *   SUPABASE_URL                 https://<project-ref>.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY    server-only key (bypasses RLS)
 *   SUPABASE_ANON_KEY            fallback, read-only unless RLS allows writes
 *
 * Only plain HTTP is used, so there is no extra dependency to install.
 */

const RAW_URL = process.env.SUPABASE_URL || "";
const RAW_KEY =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    "";

const REQUEST_TIMEOUT_MS = 15_000;

function normalizeUrl(raw) {
    let value = String(raw || "").trim();
    if (!value) return "";

    value = value.replace(/\/+$/, "");

    // Accept a pasted REST endpoint and reduce it to the project root.
    value = value.replace(/\/rest\/v1.*$/i, "");

    return value;
}

const BASE_URL = normalizeUrl(RAW_URL);
const API_KEY = String(RAW_KEY).trim();

/**
 * Throw with a useful message unless the project URL and a key are sane.
 *
 * @returns {{ baseUrl: string, apiKey: string }}
 */
function requireConfiguration() {
    if (!BASE_URL) {
        throw new Error(
            "SUPABASE_URL is not configured. Set it to https://<project-ref>.supabase.co."
        );
    }

    if (!API_KEY) {
        throw new Error(
            "SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_ANON_KEY) is not configured."
        );
    }

    let parsed;

    try {
        parsed = new URL(BASE_URL);
    } catch {
        throw new Error(
            "SUPABASE_URL is malformed. Use the project URL from Supabase → Project Settings → API."
        );
    }

    if (!["https:", "http:"].includes(parsed.protocol) || !parsed.hostname) {
        throw new Error("SUPABASE_URL must be an http(s) project URL.");
    }

    if (parsed.search || parsed.hash) {
        throw new Error("SUPABASE_URL must not contain a query string or fragment.");
    }

    if (parsed.pathname && parsed.pathname !== "/") {
        throw new Error(
            "SUPABASE_URL must be the project root, for example https://abcdefgh.supabase.co."
        );
    }

    return { baseUrl: BASE_URL, apiKey: API_KEY };
}

function isConfigured() {
    return Boolean(BASE_URL && API_KEY);
}

function buildFilterQuery(filters) {
    const query = {};

    for (const [column, value] of Object.entries(filters || {})) {
        if (value === undefined || value === null || value === "") continue;
        query[column] = String(value);
    }

    return query;
}

async function request(method, resource, options = {}) {
    const { baseUrl, apiKey } = requireConfiguration();
    const {
        query = {},
        body,
        prefer = [],
        timeoutMs = REQUEST_TIMEOUT_MS
    } = options;

    const url = new URL(`${baseUrl}/rest/v1/${String(resource).replace(/^\/+/, "")}`);

    for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        url.searchParams.set(key, String(value));
    }

    const headers = {
        apikey: apiKey,
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json"
    };

    if (body !== undefined) {
        headers["Content-Type"] = "application/json";
    }

    const preferHeader = [].concat(prefer).filter(Boolean).join(",");
    if (preferHeader) headers.Prefer = preferHeader;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response;

    try {
        response = await fetch(url, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: controller.signal
        });
    } catch (error) {
        if (error?.name === "AbortError") {
            throw new Error(`Supabase request timed out after ${timeoutMs} ms (${resource}).`);
        }
        throw new Error(`Supabase request failed (${resource}): ${error?.message || error}`);
    } finally {
        clearTimeout(timer);
    }

    const text = await response.text();
    let payload = null;

    if (text) {
        try {
            payload = JSON.parse(text);
        } catch {
            payload = text;
        }
    }

    if (!response.ok) {
        const message =
            (payload && (payload.message || payload.error_description || payload.error)) ||
            (typeof payload === "string" ? payload : "") ||
            `HTTP ${response.status}`;

        const error = new Error(
            `Supabase ${method} ${resource} failed: ${message}`
        );

        error.status = response.status;
        error.code = payload?.code;
        error.details = payload?.details;
        error.hint = payload?.hint;
        throw error;
    }

    return payload;
}

/**
 * SELECT rows.
 *
 * @param {string} table
 * @param {{ columns?: string, filters?: Record<string,string>, order?: string,
 *           limit?: number, offset?: number }} [options]
 * @returns {Promise<object[]>}
 */
async function select(table, options = {}) {
    const { columns = "*", filters, order, limit, offset } = options;

    const query = {
        select: columns,
        ...buildFilterQuery(filters)
    };

    if (order) query.order = order;
    if (limit !== undefined) query.limit = limit;
    if (offset !== undefined) query.offset = offset;

    const rows = await request("GET", table, { query });

    return Array.isArray(rows) ? rows : [];
}

/**
 * SELECT every row, page by page. PostgREST caps a single response (1000 rows
 * by default), so wide tables need explicit paging.
 *
 * @param {string} table
 * @param {{ columns?: string, filters?: Record<string,string>, order?: string,
 *           pageSize?: number, maxPages?: number }} [options]
 * @returns {Promise<object[]>}
 */
async function selectAll(table, options = {}) {
    const {
        columns = "*",
        filters,
        order,
        pageSize = 1000,
        maxPages = 20
    } = options;

    const rows = [];

    for (let page = 0; page < maxPages; page += 1) {
        const batch = await select(table, {
            columns,
            filters,
            order,
            limit: pageSize,
            offset: page * pageSize
        });

        rows.push(...batch);

        if (batch.length < pageSize) break;
    }

    return rows;
}

async function insert(table, rows, options = {}) {    const { returning = false } = options;

    return request("POST", table, {
        body: rows,
        prefer: returning ? ["return=representation"] : ["return=minimal"]
    });
}

/**
 * INSERT with ON CONFLICT (merge) semantics.
 *
 * @param {string} table
 * @param {object|object[]} rows
 * @param {{ onConflict: string, returning?: boolean }} options
 */
async function upsert(table, rows, options = {}) {
    const { onConflict, returning = false } = options;

    const query = onConflict ? { on_conflict: onConflict } : {};

    return request("POST", table, {
        query,
        body: rows,
        prefer: [
            "resolution=merge-duplicates",
            returning ? "return=representation" : "return=minimal"
        ]
    });
}

async function update(table, values, options = {}) {
    const { filters, returning = false } = options;

    return request("PATCH", table, {
        query: buildFilterQuery(filters),
        body: values,
        prefer: returning ? ["return=representation"] : ["return=minimal"]
    });
}

async function remove(table, options = {}) {
    const { filters } = options;

    return request("DELETE", table, {
        query: buildFilterQuery(filters),
        prefer: ["return=minimal"]
    });
}

async function rpc(name, args = {}) {
    return request("POST", `rpc/${name}`, { body: args });
}

module.exports = {
    isConfigured,
    requireConfiguration,
    select,
    selectAll,
    insert,
    upsert,
    update,
    remove,
    rpc,
    request
};