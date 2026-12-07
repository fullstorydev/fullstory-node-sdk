#!/usr/bin/env node
// Converts a Swagger 2.0 spec into OpenAPI 3.0 and rewrites every definition
// marked `x-fs-oneof` into a `oneOf` of single-member variants.
//
// Swagger 2.0 cannot express a protobuf `oneof`: grpc-gateway flattens the
// members into optional sibling properties. The proto carries the member
// list, so it is read alongside the swagger.
//
// usage: node scripts/swagger-oneof-to-openapi3.mjs <in.swagger.json> <in.proto> <out.openapi.json>
import { readFileSync, writeFileSync } from 'node:fs';

const [swaggerPath, protoPath, outPath] = process.argv.slice(2);
if (!swaggerPath || !protoPath || !outPath) {
    console.error('usage: swagger-oneof-to-openapi3.mjs <in.swagger.json> <in.proto> <out.openapi.json>');
    process.exit(2);
}

const swagger = JSON.parse(readFileSync(swaggerPath, 'utf8'));
const proto = readFileSync(protoPath, 'utf8');

// ---------- proto: message -> oneof name -> member field names ----------

function matchBrace(src, open) {
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return i;
    }
    throw new Error('unbalanced braces in proto');
}

const stripped = proto.replace(/\/\/[^\n]*/g, '');
const oneofs = {}; // message -> { oneofName: [jsonName] }
for (const m of stripped.matchAll(/\bmessage\s+(\w+)\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const body = stripped.slice(open + 1, matchBrace(stripped, open));
    for (const o of body.matchAll(/\boneof\s+(\w+)\s*\{/g)) {
        const oo = o.index + o[0].length - 1;
        const inner = body.slice(oo + 1, matchBrace(body, oo));
        const members = [...inner.matchAll(/([\w.]+)\s+(\w+)\s*=\s*\d+\s*(\[[^\]]*\])?\s*;/g)].map((f) => {
            const jn = /json_name\s*=\s*"([^"]+)"/.exec(f[3] || '');
            return jn ? jn[1] : f[2];
        });
        (oneofs[m[1]] ||= {})[o[1]] = members;
    }
}

// ---------- swagger 2 -> openapi 3 ----------

// Nested protobuf types (Match.UrlPart) would become their own folder and collide on short names
// (Window.Type, MetricView.Type). Flatten them into one name (MatchUrlPart).
const flatName = (name) => {
    const parts = name.split('.');
    let i = parts.length - 1;
    while (i > 0 && /^[A-Z]/.test(parts[i - 1])) i--;
    return [...parts.slice(0, i), parts.slice(i).join('')].join('.');
};

// v3beta reuses the v2 error shape; point at the v2 definition so the committed v2 ErrorResponse is not regenerated.
const V2_ERROR = 'fullstory.v2.apierror.ErrorResponse';
const V3_ERROR = 'fullstory.v3beta.apierror.ErrorResponse';
const renameRef = (name) => (name === V3_ERROR ? V2_ERROR : flatName(name));

const rewriteRefs = (node) => {
    if (Array.isArray(node)) return node.map(rewriteRefs);
    if (node && typeof node === 'object') {
        return Object.fromEntries(
            Object.entries(node).map(([k, v]) => [k, k === '$ref' ? '#/components/schemas/' + renameRef(v.replace('#/definitions/', '')) : rewriteRefs(v)]),
        );
    }
    return node;
};

const cap = (s) => s.replace(/(^|_)(\w)/g, (_, __, c) => c.toUpperCase());

const schemas = {};
schemas[V2_ERROR] = {
    type: 'object',
    description: 'A structured error response from the server',
    properties: {
        message: { type: 'string', description: 'Long form description of what went wrong' },
        code: { type: 'string', description: 'A short snake-cased value that is safe to handle programmatically' },
    },
    required: ['message', 'code'],
};
for (const [rawName, def] of Object.entries(rewriteRefs(swagger.definitions || {}))) {
    if (rawName === V3_ERROR) continue;
    const name = flatName(rawName);
    const oneofName = def['x-fs-oneof'];
    if (!oneofName) {
        schemas[name] = def;
        continue;
    }
    const short = name.split('.').pop();
    const members = oneofs[short]?.[oneofName];
    if (!members?.length) throw new Error(`${name}: no oneof "${oneofName}" found in ${protoPath}`);
    const prefix = name.slice(0, name.length - short.length);
    const { 'x-fs-oneof': _drop, properties = {}, ...rest } = def;
    const siblings = Object.fromEntries(Object.entries(properties).filter(([k]) => !members.includes(k)));
    const variants = members.map((member) => {
        if (!properties[member]) throw new Error(`${name}: oneof member "${member}" missing from swagger`);
        const vname = `${prefix}${short}With${cap(member)}`;
        schemas[vname] = {
            type: 'object',
            properties: { ...siblings, [member]: properties[member] },
            required: [member],
        };
        return { $ref: `#/components/schemas/${vname}` };
    });
    schemas[name] = { ...rest, oneOf: variants };
}

const respContent = (r) => {
    const { schema, ...others } = r;
    return schema ? { ...others, content: { 'application/json': { schema: rewriteRefs(schema) } } } : others;
};

const paths = {};
for (const [p, ops] of Object.entries(swagger.paths)) {
    paths[p] = {};
    for (const [method, op] of Object.entries(ops)) {
        const { parameters = [], responses = {}, consumes: _c, produces: _p, ...rest } = op;
        const out = { ...rest };
        const params = rewriteRefs(parameters);
        const body = params.find((x) => x.in === 'body');
        const others = params.filter((x) => x.in !== 'body').map((x) => {
            const { type, format, items, enum: en, ...r } = x;
            return { ...r, schema: { type, format, items, enum: en } };
        });
        if (others.length) out.parameters = others;
        if (body) {
            out['x-codegen-request-body-name'] = 'body'; // templates expect the swagger 2 name
            out.requestBody = { required: !!body.required, content: { 'application/json': { schema: body.schema } } };
        }
        out.responses = Object.fromEntries(Object.entries(responses).map(([c, r]) => [c, respContent(r)]));
        paths[p][method] = out;
    }
}

const host = swagger.host ? `${(swagger.schemes || ['https'])[0]}://${swagger.host}${swagger.basePath || ''}` : undefined;
const out = {
    openapi: '3.0.3',
    info: swagger.info,
    tags: swagger.tags,
    servers: host ? [{ url: host }] : undefined,
    paths,
    components: {
        schemas,
        securitySchemes: swagger.securityDefinitions
            ? Object.fromEntries(Object.entries(swagger.securityDefinitions).map(([k, v]) => [k, v.type === 'apiKey' ? v : v]))
            : undefined,
    },
    security: swagger.security,
};
writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n');
console.log(`wrote ${outPath} (${Object.keys(schemas).length} schemas, ${Object.keys(oneofs).length} messages with oneof)`);
