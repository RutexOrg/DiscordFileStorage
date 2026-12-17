import { assert } from "./assert";
import { request, test, withApp } from "./_helpers.js";

function basicAuth(username: string, password: string): string {
    return "Basic " + Buffer.from(username + ":" + password).toString("base64");
}

test("CORS: preflight for PUT /api/upload answers without credentials and allows Authorization", async () => {
    await withApp(async (t) => {
        // USERS is on on purpose: the preflight must be answered before the auth middleware.
        const response = await request(t.baseUrl, "OPTIONS", "/api/upload?path=/a.bin", {
            headers: {
                Origin: "http://example.test",
                "Access-Control-Request-Method": "PUT",
                "Access-Control-Request-Headers": "authorization,content-type",
            },
        });

        assert.is(response.status, 204);
        assert.equal(response.headers["access-control-allow-origin"], "*");
        const allowMethods = String(response.headers["access-control-allow-methods"] ?? "");
        const allowHeaders = String(response.headers["access-control-allow-headers"] ?? "").toLowerCase();
        assert.ok(allowMethods.includes("PUT"), "PUT allowed: " + allowMethods);
        assert.ok(allowHeaders.includes("authorization"), "Authorization allowed");
        assert.ok(allowHeaders.includes("content-type"), "Content-Type allowed");
        assert.is(response.headers["access-control-allow-credentials"], undefined);

        // Same for a WebDAV preflight: it must not be blocked by the Basic auth middleware.
        const davPreflight = await request(t.baseUrl, "OPTIONS", "/dav/", {
            headers: {
                Origin: "http://example.test",
                "Access-Control-Request-Method": "PUT",
            },
        });
        assert.is(davPreflight.status, 204);
        assert.equal(davPreflight.headers["access-control-allow-origin"], "*");
    }, { users: "user:pass" });
});

test("CORS: cross-origin PUT /api/upload with Basic auth stores the file", async () => {
    await withApp(async (t) => {
        const data = Buffer.from("cors upload body");
        const auth = basicAuth("user", "pass");

        const response = await request(t.baseUrl, "PUT", "/api/upload?path=" + encodeURIComponent("/cors/a.txt"), {
            body: data,
            headers: {
                Origin: "http://example.test",
                Authorization: auth,
                "Content-Type": "application/octet-stream",
            },
        });

        assert.is(response.status, 201);
        assert.equal(response.headers["access-control-allow-origin"], "*");
        const json = JSON.parse(response.body.toString()) as { path: string; size: number };
        assert.equal(json.path, "/cors/a.txt");
        assert.equal(json.size, data.length);

        const downloaded = await request(t.baseUrl, "GET", "/cors/a.txt", { headers: { Authorization: auth } });
        assert.is(downloaded.status, 200);
        assert.ok(downloaded.body.equals(data), "the uploaded bytes are readable");
    }, { users: "user:pass" });
});