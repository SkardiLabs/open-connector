import type { ExecutionContext, ResolvedCredential, TransitFileStore } from "../../core/types.ts";

import { afterEach, describe, expect, it, vi } from "vitest";
import { executeAction } from "../../core/execution.ts";
import { setDefaultGuardedFetchDnsLookup } from "../../core/guarded-fetch.ts";
import { provider } from "./definition.ts";
import { executors, proxy } from "./executors.ts";

interface CapturedRequest {
  url: URL;
  authorization: string | null;
  apiArg: Record<string, unknown>;
  rawApiArg: string | null;
  pathRoot: string | null;
  body: unknown;
}

const oauthCredential: Extract<ResolvedCredential, { authType: "oauth2" }> = {
  authType: "oauth2",
  accessToken: "dropbox-access-token",
  tokenType: "Bearer",
  profile: { accountId: "dropbox:test", displayName: "Dropbox test", grantedScopes: [] },
  metadata: {},
};

afterEach(() => {
  setDefaultGuardedFetchDnsLookup(null);
  vi.unstubAllGlobals();
});

const dnsContext: ExecutionContext = {
  getCredential: async () => oauthCredential,
};

describe("Dropbox host DNS validation", () => {
  it("rejects an action host that resolves to cloud metadata before any fetch", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    setDefaultGuardedFetchDnsLookup(async () => [{ address: "169.254.169.254", family: 4 }]);

    const result = await executors["dropbox.get_current_account"]!({}, dnsContext);

    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("must not resolve to private or reserved IP addresses") },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a proxy base URL that resolves to cloud metadata before any fetch", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    setDefaultGuardedFetchDnsLookup(async () => [{ address: "169.254.169.254", family: 4 }]);

    const result = await proxy({ endpoint: "/files/download", method: "POST" }, dnsContext);

    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("must not resolve to private or reserved IP addresses") },
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Dropbox transit downloads", () => {
  it("downloads a file byte-for-byte into transit storage", async () => {
    const content = new Uint8Array([68, 114, 111, 112, 0, 255]);
    const requests = stubResponses([
      dropboxDownloadResponse(content, {
        ".tag": "file",
        id: "id:document-1",
        name: "document.pdf",
        size: content.length,
      }),
    ]);
    const { store, create } = createTransitFileStore(1024);

    const result = await executeDropboxAction("download_file", { path: "/document.pdf" }, store);

    expect(result).toEqual({
      ok: true,
      output: {
        fileId: "id:document-1",
        name: "document.pdf",
        mimeType: "application/pdf",
        sizeBytes: content.length,
        file: {
          fileId: "transit-file-1",
          downloadUrl: "http://localhost/api/files/transit-file-1",
          sizeBytes: content.length,
          name: "document.pdf",
          mimeType: "application/pdf",
        },
      },
    });
    expect(requests[0]?.url.pathname).toBe("/2/files/download");
    expect(requests[0]?.authorization).toBe("Bearer dropbox-access-token");
    expect(requests[0]?.pathRoot).toBeNull();
    expect(requests[0]?.apiArg).toEqual({ path: "/document.pdf" });
    expect(create).toHaveBeenCalledOnce();
    expect(new Uint8Array(await create.mock.calls[0]![0].arrayBuffer())).toEqual(content);
  });

  it("downloads a shared-link file with a transit filename override", async () => {
    const content = new Uint8Array([1, 2, 3]);
    const requests = stubResponses([
      dropboxDownloadResponse(content, {
        ".tag": "file",
        id: "id:shared-1",
        name: "source.bin",
        size: content.length,
      }),
    ]);
    const { store } = createTransitFileStore(1024);

    const result = await executeDropboxAction(
      "get_shared_link_file",
      {
        url: "https://www.dropbox.com/scl/fi/example/source.bin",
        path: "/nested/source.bin",
        fileName: "renamed.bin",
      },
      store,
    );

    expect(result).toMatchObject({
      ok: true,
      output: {
        fileId: "id:shared-1",
        name: "source.bin",
        sizeBytes: content.length,
        file: { name: "renamed.bin", sizeBytes: content.length },
      },
    });
    expect(requests[0]?.url.pathname).toBe("/2/sharing/get_shared_link_file");
    expect(requests[0]?.apiArg).toEqual({
      url: "https://www.dropbox.com/scl/fi/example/source.bin",
      path: "/nested/source.bin",
    });
  });

  it("rejects a reported file size above the transit limit before storing", async () => {
    const requests = stubResponses([
      dropboxDownloadResponse(new Uint8Array([1]), {
        ".tag": "file",
        id: "id:large-1",
        name: "large.bin",
        size: 3,
      }),
    ]);
    const { store, create } = createTransitFileStore(2);

    const result = await executeDropboxAction("download_file", { path: "/large.bin" }, store);

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "invalid_input",
        message: "Dropbox download exceeds 2 bytes",
        details: { status: 413 },
      },
    });
    expect(requests).toHaveLength(1);
    expect(create).not.toHaveBeenCalled();
  });

  it("enforces the transit limit when the response exceeds reported metadata", async () => {
    stubResponses([
      dropboxDownloadResponse(new Uint8Array([1, 2, 3]), {
        ".tag": "file",
        id: "id:growing-1",
        name: "growing.bin",
        size: 1,
      }),
    ]);
    const { store, create } = createTransitFileStore(2);

    const result = await executeDropboxAction("download_file", { path: "/growing.bin" }, store);

    expect(result).toMatchObject({
      ok: false,
      error: { message: "Dropbox download exceeds 2 bytes", details: { status: 413 } },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ["download_file", { path: "/document.pdf" }],
    ["get_shared_link_file", { url: "https://www.dropbox.com/s/example/document.pdf" }],
  ] as const)("returns a clear error when %s has no transit storage", async (actionName, input) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    const result = await executeDropboxAction(actionName, input);

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "invalid_input",
        message: `dropbox ${actionName} requires local transit file storage`,
      },
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Dropbox-API-Arg header encoding", () => {
  it("escapes a non-ASCII path so the header stays inside ByteString", async () => {
    const content = new Uint8Array([1, 2, 3]);
    const requests = stubResponses([
      dropboxDownloadResponse(content, {
        ".tag": "file",
        id: "id:cjk-1",
        // ASCII on purpose: this fixture rides the RESPONSE header, which is
        // under the same ByteString limit. The request header is what is
        // under test here.
        name: "kkndme.pdf",
        size: content.length,
      }),
    ]);
    const { store } = createTransitFileStore(1024);

    // DEL (0x7F) is ASCII but not a valid header byte, and Dropbox's docs ask
    // for it to be escaped alongside non-ASCII; an astral character exercises
    // the surrogate-pair path.
    const path = "/kkndme \u5929\u6daf \ud83d\ude00\u007f.pdf";
    const result = await executeDropboxAction("download_file", { path }, store);

    expect(result).toMatchObject({ ok: true });
    // Assert the RAW header, not the parsed object: JSON.parse decodes \uXXXX,
    // so the parsed form is identical either way and cannot fail on a regression.
    expect(requests[0]?.rawApiArg).toBe(String.raw`{"path":"/kkndme \u5929\u6daf \ud83d\ude00\u007f.pdf"}`);
    expect(requests[0]?.rawApiArg).toMatch(/^[\u0020-\u007e]*$/);
    expect(requests[0]?.apiArg).toEqual({ path });
  });
});

describe("Dropbox membership", () => {
  it.each(["file", "folder"] as const)(
    "preserves %s user, group and invitee grants across cursor pages",
    async (kind) => {
      const users = [
        {
          access_type: { ".tag": "owner" },
          user: { account_id: "dbid:owner", email: "owner@example.com", display_name: "Owner", same_team: true },
          is_inherited: false,
          permissions: [],
        },
      ];
      const groups = [
        {
          access_type: { ".tag": "editor" },
          group: { group_id: "g:team", group_name: "Team", same_team: true },
          is_inherited: false,
          permissions: [],
        },
      ];
      const invitees = [
        {
          access_type: { ".tag": "viewer" },
          invitee: { ".tag": "email", email: "pending@example.com" },
          is_inherited: false,
          permissions: [],
        },
      ];
      const requests = stubResponses([
        Response.json({ users, groups, invitees, cursor: "opaque-next-page" }),
        Response.json({ users: [], groups: [], invitees: [] }),
      ]);

      expect(
        await executeDropboxAction(
          kind === "file" ? "list_file_members" : "list_folder_members",
          kind === "file"
            ? { file: "id:file-1", includeInherited: false, limit: 1 }
            : { sharedFolderId: "1234", path: "/shared/nested ", limit: 1 },
        ),
      ).toEqual({ ok: true, output: { users, groups, invitees, cursor: "opaque-next-page" } });
      expect(
        await executeDropboxAction(kind === "file" ? "list_file_members_continue" : "list_folder_members_continue", {
          cursor: "opaque-next-page",
        }),
      ).toEqual({
        ok: true,
        output: { users: [], groups: [], invitees: [], cursor: null },
      });
      expect(requests.map((request) => [request.url.pathname, request.authorization, request.body])).toEqual([
        [
          `/2/sharing/list_${kind}_members`,
          "Bearer dropbox-access-token",
          kind === "file"
            ? { file: "id:file-1", include_inherited: false, limit: 1 }
            : { shared_folder_id: "1234", path: "/shared/nested ", limit: 1 },
        ],
        [`/2/sharing/list_${kind}_members/continue`, "Bearer dropbox-access-token", { cursor: "opaque-next-page" }],
      ]);
      for (const name of [`list_${kind}_members`, `list_${kind}_members_continue`]) {
        expect(provider.actions.find((action) => action.name === name)?.requiredScopes).toEqual(["sharing.read"]);
      }
    },
  );

  it.each([
    ["list_file_members", { file: "id:file-1" }, 403, "access_error/no_permission", "authorization_failed"],
    ["list_file_members_continue", { cursor: "expired" }, 409, "invalid_cursor", "invalid_input"],
    ["list_folder_members", { sharedFolderId: "not-shared" }, 409, "invalid_id", "invalid_input"],
    ["list_folder_members_continue", { cursor: "expired" }, 409, "invalid_cursor", "invalid_input"],
  ] as const)("keeps %s upstream refusal distinct from an empty ACL", async (name, input, status, summary, code) => {
    const requests = stubResponses([Response.json({ error_summary: summary }, { status })]);
    expect(await executeDropboxAction(name, input)).toMatchObject({
      ok: false,
      error: { code, message: summary, details: { status, details: { upstreamStatus: status } } },
    });
    expect(requests).toHaveLength(1);
  });

  it.each(["list_file_members", "list_folder_members"] as const)(
    "rejects malformed %s arrays instead of reporting complete empty access",
    async (action) => {
      stubResponses([Response.json({ users: [], invitees: [] })]);
      expect(
        await executeDropboxAction(
          action,
          action === "list_file_members" ? { file: "id:file-1" } : { sharedFolderId: "1234" },
        ),
      ).toMatchObject({
        ok: false,
        error: { code: "provider_error", message: "dropbox groups must be an array" },
      });
    },
  );

  it("preserves explicit-sharing changes on initial and continued listing pages", async () => {
    const entry = { ".tag": "file", id: "id:file-1", name: "notes.txt", has_explicit_shared_members: true };
    const requests = stubResponses([
      Response.json({ entries: [entry], cursor: "next", has_more: true }),
      Response.json({ entries: [{ ...entry, has_explicit_shared_members: false }], cursor: "done", has_more: false }),
      Response.json({ ".tag": "folder", id: "id:folder-1", name: "private" }),
    ]);
    expect(
      await executeDropboxAction("list_folder", { path: "", includeHasExplicitSharedMembers: true }),
    ).toMatchObject({
      ok: true,
      output: { entries: [{ hasExplicitSharedMembers: true }] },
    });
    expect(await executeDropboxAction("list_folder_continue", { cursor: "next" })).toMatchObject({
      ok: true,
      output: { entries: [{ hasExplicitSharedMembers: false }] },
    });
    expect(await executeDropboxAction("get_metadata", { path: "id:folder-1" })).toMatchObject({
      ok: true,
      output: { metadata: { hasExplicitSharedMembers: null } },
    });
    expect(requests[0]?.body).toEqual({ path: "", include_has_explicit_shared_members: true });
  });
});

describe("Dropbox shared namespaces", () => {
  it.each([
    [
      { ".tag": "user", home_namespace_id: "11", root_namespace_id: "11" },
      { kind: "user", rootNamespaceId: "11", homePath: null },
    ],
    [
      { ".tag": "team", home_namespace_id: "11", root_namespace_id: "22", home_path: "/Member" },
      { kind: "team", rootNamespaceId: "22", homePath: "/Member" },
    ],
  ])("gets the account's root coordinates for %j", async (rootInfo, expected) => {
    const requests = stubResponses([Response.json({ root_info: rootInfo })]);
    expect(await executeDropboxAction("get_path_roots", {})).toEqual({
      ok: true,
      output: { ...expected, homeNamespaceId: "11" },
    });
    expect(requests[0]?.url.pathname).toBe("/2/users/get_current_account");
    expect(requests[0]?.pathRoot).toBeNull();
  });

  it.each([
    {
      action: "list_folders",
      next: "list_folders_continue",
      raw: {
        shared_folder_id: "1234",
        folder_id: "id:folder",
        name: "Mounted",
        is_team_folder: false,
        is_inside_team_folder: true,
        path_lower: "/mounted",
      },
      normalized: {
        sharedFolderId: "1234",
        folderId: "id:folder",
        name: "Mounted",
        isTeamFolder: false,
        isInsideTeamFolder: true,
        pathLower: "/mounted",
      },
    },
    {
      action: "list_mountable_folders",
      next: "list_mountable_folders_continue",
      raw: { shared_folder_id: "7890", name: "Unmounted", is_team_folder: false, is_inside_team_folder: false },
      normalized: {
        sharedFolderId: "7890",
        folderId: null,
        name: "Unmounted",
        isTeamFolder: false,
        isInsideTeamFolder: false,
        pathLower: null,
      },
    },
    {
      action: "list_received_files",
      next: "list_received_files_continue",
      raw: {
        id: "id:received",
        name: "plan.pdf",
        parent_shared_folder_id: "1234",
        preview_url: "https://www.dropbox.com/scl/fi/private-fixture",
      },
      normalized: { id: "id:received", name: "plan.pdf", pathLower: null, parentSharedFolderId: "1234" },
    },
  ])("makes the initial and correct continuation calls for $action", async ({ action, next, raw, normalized }) => {
    const requests = stubResponses([
      Response.json({ entries: [raw], cursor: "opaque_cursor" }),
      Response.json({ entries: [] }),
    ]);
    const pathRoot = { kind: "root", namespaceId: "22" };
    expect(await executeDropboxAction(action, { limit: 1, pathRoot })).toEqual({
      ok: true,
      output: { entries: [normalized], cursor: "opaque_cursor" },
    });
    expect(await executeDropboxAction(next, { cursor: "opaque_cursor", pathRoot })).toEqual({
      ok: true,
      output: { entries: [], cursor: null },
    });
    expect(requests.map(({ url, pathRoot, body }) => [url.pathname, pathRoot, body])).toEqual([
      [`/2/sharing/${action}`, '{".tag":"root","root":"22"}', { limit: 1 }],
      [`/2/sharing/${action}/continue`, '{".tag":"root","root":"22"}', { cursor: "opaque_cursor" }],
    ]);
  });

  it("roots listing, continuation, metadata, ACL reads, and download to the same unmounted namespace", async () => {
    const name = " plan.pdf ";
    const path = `/资料/${name}`;
    const pathRoot = { kind: "namespace_id", namespaceId: "1234" };
    const file = { ".tag": "file", id: "id:plan", name, path_display: path, path_lower: path, size: 1 };
    const members = { users: [], groups: [], invitees: [] };
    const bytes = new Uint8Array([42]);
    const requests = stubResponses([
      Response.json({ entries: [file], has_more: true, cursor: "next" }),
      Response.json({ entries: [], has_more: false, cursor: "done" }),
      Response.json(file),
      Response.json({ ...members, cursor: "next-members" }),
      Response.json(members),
      Response.json({ ...members, cursor: "next-folder-members" }),
      Response.json(members),
      dropboxDownloadResponse(bytes, { ".tag": "file", id: "id:plan", name, size: 1 }),
    ]);
    const { store, create } = createTransitFileStore(1024);
    expect(await executeDropboxAction("list_folder", { path: "", pathRoot })).toMatchObject({
      ok: true,
      output: { entries: [{ name, pathDisplay: path, pathLower: path }], cursor: "next", hasMore: true },
    });
    expect(await executeDropboxAction("list_folder_continue", { cursor: "next", pathRoot })).toMatchObject({
      ok: true,
      output: { entries: [], cursor: "done", hasMore: false },
    });
    expect(await executeDropboxAction("get_metadata", { path, pathRoot })).toMatchObject({
      ok: true,
      output: { metadata: { id: "id:plan", name, pathDisplay: path, pathLower: path } },
    });
    expect(await executeDropboxAction("list_file_members", { file: path, pathRoot })).toMatchObject({ ok: true });
    expect(
      await executeDropboxAction("list_file_members_continue", { cursor: "next-members", pathRoot }),
    ).toMatchObject({ ok: true });
    expect(
      await executeDropboxAction("list_folder_members", { sharedFolderId: "1234", path: "ns:1234", pathRoot }),
    ).toMatchObject({ ok: true });
    expect(
      await executeDropboxAction("list_folder_members_continue", { cursor: "next-folder-members", pathRoot }),
    ).toMatchObject({ ok: true });
    expect(await executeDropboxAction("download_file", { path, pathRoot }, store)).toMatchObject({
      ok: true,
      output: { fileId: "id:plan", name },
    });
    expect(requests.map((request) => request.pathRoot)).toEqual(
      Array(8).fill('{".tag":"namespace_id","namespace_id":"1234"}'),
    );
    expect(requests.map((request) => request.body)).toEqual([
      { path: "" },
      { cursor: "next" },
      { path },
      { file: path },
      { cursor: "next-members" },
      { shared_folder_id: "1234", path: "ns:1234" },
      { cursor: "next-folder-members" },
      null,
    ]);
    expect(requests[7]?.apiArg).toEqual({ path });
    expect(new Uint8Array(await create.mock.calls[0]![0].arrayBuffer())).toEqual(bytes);
  });

  it.each([
    ["list_folders", {}, {}],
    ["list_folders_continue", { cursor: "next" }, { entries: [{}] }],
    ["list_received_files", {}, { entries: [], cursor: 17 }],
    ["list_received_files_continue", { cursor: "next" }, { entries: [], cursor: "" }],
    ["list_folder", { pathRoot: { kind: "home" } }, { entries: [], cursor: "done" }],
    [
      "list_folder",
      { pathRoot: { kind: "home" } },
      { entries: [{ ".tag": "file", name: "Missing ID" }], cursor: "done", has_more: false },
    ],
    ["list_folder_continue", { cursor: "next", pathRoot: { kind: "home" } }, { cursor: "done", has_more: false }],
  ] as const)("rejects a malformed page for %s", async (action, input, payload) => {
    stubResponses([Response.json(payload)]);
    expect(await executeDropboxAction(action, input)).toMatchObject({
      ok: false,
      error: { code: "provider_error", details: { status: 502 } },
    });
  });

  it("preserves the upstream invalid-root response on continuation", async () => {
    const body = { error: { ".tag": "invalid_root", invalid_root: { ".tag": "team", root_namespace_id: "44" } } };
    stubResponses([Response.json(body, { status: 422 })]);
    expect(
      await executeDropboxAction("list_folder_continue", {
        cursor: "next",
        pathRoot: { kind: "root", namespaceId: "22" },
      }),
    ).toMatchObject({
      ok: false,
      error: { details: { status: 422, details: { upstreamStatus: 422, body } } },
    });
  });

  it("rejects invalid root combinations and unsupported page limits before dispatch", async () => {
    const requests = stubResponses([]);
    for (const [action, input] of [
      ["get_metadata", { path: "/doc", pathRoot: { kind: "root" } }],
      ["list_folder", { pathRoot: { kind: "home", namespaceId: "44" } }],
      ["list_folder", { pathRoot: { kind: "namespace_id", namespaceId: "44\r\n" } }],
      ["list_received_files", { limit: 301 }],
      ["list_folders", { limit: 1001 }],
    ] as const) {
      expect(await executeDropboxAction(action, input)).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    }
    expect(requests).toEqual([]);
  });
});

describe("Dropbox received file reads", () => {
  const file = { id: "id:received", name: "plan.pdf" };
  const preview = "https://www.dropbox.com/scl/fi/private-fixture?rlkey=fixture";
  const sharingMetadata = { ...file, preview_url: preview };
  const linkMetadata = {
    ...file,
    ".tag": "file",
    rev: "live-revision",
    server_modified: "2026-11-25T14:39:00Z",
    size: 1,
    url: preview,
  };

  it("reads the revision and downloads bytes through Dropbox without exposing the preview link", async () => {
    const bytes = new Uint8Array([42]);
    const requests = stubResponses([
      Response.json(sharingMetadata),
      Response.json(linkMetadata),
      Response.json(sharingMetadata),
      dropboxDownloadResponse(bytes, linkMetadata),
    ]);
    const { store, create } = createTransitFileStore(1024);
    const pathRoot = { kind: "home" };
    const input = { fileId: file.id, pathRoot };
    expect(await executeDropboxAction("get_received_file_metadata", input)).toEqual({
      ok: true,
      output: {
        metadata: { ...file, rev: "live-revision", serverModified: "2026-11-25T14:39:00Z", sizeBytes: 1 },
      },
    });
    const download = await executeDropboxAction(
      "download_received_file",
      { ...input, expectedRevision: "live-revision" },
      store,
    );
    expect(download).toMatchObject({ ok: true, output: { fileId: file.id, sizeBytes: 1 } });
    expect(JSON.stringify(download)).not.toContain(preview);
    expect(new Uint8Array(await create.mock.calls[0]![0].arrayBuffer())).toEqual(bytes);
    expect(requests.map(({ url, pathRoot }) => [url.href, pathRoot])).toEqual([
      ["https://api.dropboxapi.com/2/sharing/get_file_metadata", '{".tag":"home"}'],
      ["https://api.dropboxapi.com/2/sharing/get_shared_link_metadata", '{".tag":"home"}'],
      ["https://api.dropboxapi.com/2/sharing/get_file_metadata", '{".tag":"home"}'],
      ["https://content.dropboxapi.com/2/sharing/get_shared_link_file", '{".tag":"home"}'],
    ]);
    expect(requests[0]?.body).toEqual({ file: file.id });
    expect(requests[1]?.body).toEqual({ url: preview });
    expect(requests[3]?.apiArg).toEqual({ url: preview });
  });

  it("rejects a different or omitted link identity and stores no bytes", async () => {
    stubResponses([
      Response.json(sharingMetadata),
      Response.json({ ...linkMetadata, id: undefined }),
      Response.json(sharingMetadata),
      dropboxDownloadResponse(new Uint8Array([42]), { ...linkMetadata, id: "id:different" }),
    ]);
    const { store, create } = createTransitFileStore(1024);
    const input = { fileId: file.id };
    expect(await executeDropboxAction("get_received_file_metadata", input)).toMatchObject({
      ok: false,
      error: { code: "provider_error" },
    });
    expect(await executeDropboxAction("download_received_file", input, store)).toMatchObject({
      ok: false,
      error: { code: "provider_error" },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["new-revision", undefined])("stores no bytes when the returned revision is %s", async (rev) => {
    stubResponses([
      Response.json(sharingMetadata),
      dropboxDownloadResponse(new Uint8Array([42]), { ...linkMetadata, rev }),
    ]);
    const { store, create } = createTransitFileStore(1024);
    expect(
      await executeDropboxAction(
        "download_received_file",
        { fileId: file.id, expectedRevision: "live-revision" },
        store,
      ),
    ).toMatchObject({
      ok: false,
      error: { message: "dropbox received file revision does not match the requested revision" },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("uses the transit limit and redacts provider errors that echo a preview link", async () => {
    stubResponses([
      Response.json(sharingMetadata),
      dropboxDownloadResponse(new Uint8Array([42]), { ...linkMetadata, size: 3 }),
      Response.json(sharingMetadata),
      Response.json(
        { error_summary: preview, error: { ".tag": "shared_link_access_denied", link: preview } },
        { status: 409 },
      ),
    ]);
    const { store, create } = createTransitFileStore(2);
    const input = { fileId: file.id };
    expect(await executeDropboxAction("download_received_file", input, store)).toMatchObject({
      ok: false,
      error: { details: { status: 413 } },
    });
    const refused = await executeDropboxAction("download_received_file", input, store);
    expect(refused).toMatchObject({
      ok: false,
      error: {
        message: "shared_link_access_denied",
        details: {
          status: 409,
          details: { upstreamStatus: 409, body: { error: { ".tag": "shared_link_access_denied" } } },
        },
      },
    });
    expect(JSON.stringify(refused)).not.toContain(preview);
    expect(create).not.toHaveBeenCalled();
  });
});

function dropboxDownloadResponse(content: Uint8Array, metadata: Record<string, unknown>): Response {
  return new Response(Uint8Array.from(content), {
    headers: {
      "content-type": "application/pdf",
      "dropbox-api-result": JSON.stringify(metadata),
    },
  });
}

function stubResponses(responses: Response[]): CapturedRequest[] {
  const requests: CapturedRequest[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push({
      url: new URL(request.url),
      authorization: request.headers.get("authorization"),
      apiArg: JSON.parse(request.headers.get("dropbox-api-arg") ?? "{}") as Record<string, unknown>,
      rawApiArg: request.headers.get("dropbox-api-arg"),
      pathRoot: request.headers.get("dropbox-api-path-root"),
      body: request.body === null ? null : await request.json(),
    });
    const response = responses.shift();
    if (!response) {
      throw new Error(`Unexpected Dropbox request to ${request.url}`);
    }
    return response;
  });
  return requests;
}

function createTransitFileStore(maxBytes: number): {
  store: TransitFileStore;
  create: ReturnType<typeof vi.fn<TransitFileStore["create"]>>;
} {
  const create = vi.fn<TransitFileStore["create"]>(async (file) => ({
    fileId: "transit-file-1",
    downloadUrl: "http://localhost/api/files/transit-file-1",
    sizeBytes: file.size,
    name: file.name,
    mimeType: file.type,
  }));
  return {
    create,
    store: {
      maxBytes,
      create,
      async read() {
        throw new Error("read is not expected in this test");
      },
      async delete() {
        return false;
      },
    },
  };
}

async function executeDropboxAction(
  actionName: string,
  input: Record<string, unknown>,
  transitFiles?: TransitFileStore,
) {
  const context: ExecutionContext = {
    getCredential: async (service) => {
      expect(service).toBe("dropbox");
      return oauthCredential;
    },
  };
  if (transitFiles) {
    context.transitFiles = transitFiles;
  }
  return executeAction(
    provider.actions.find((action) => action.name === actionName)!,
    executors[`dropbox.${actionName}`],
    input,
    context,
  );
}
