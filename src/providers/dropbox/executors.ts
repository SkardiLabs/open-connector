import type {
  CredentialValidators,
  ProviderExecutors,
  ProviderProxyExecutor,
  TransitFileWriter,
} from "../../core/types.ts";
import type { ProviderActionHandlers } from "../provider-executors.ts";
import type { OAuthProviderContext } from "../provider-executors.ts";

import { Buffer } from "node:buffer";
import {
  compactObject,
  objectArray,
  optionalBoolean,
  optionalNumber,
  optionalRawString,
  optionalRecord as asOptionalObject,
  optionalString as asOptionalString,
  requiredRawString,
  requiredRecord,
  requiredString,
} from "../../core/cast.ts";
import { storeResponseInTransit } from "../../core/request.ts";
import { requireOAuthCredential } from "../provider-credentials.ts";
import { defineOAuthProviderExecutors } from "../provider-executors.ts";
import {
  createProviderProxyUrl,
  normalizeProviderProxyEndpoint,
  normalizeProviderProxyHeaders,
  readProviderProxyResponse,
  toProviderProxyError,
} from "../provider-proxy.ts";
import {
  createProviderFetch,
  providerInputError,
  ProviderRequestError,
  providerResponseError,
  providerUserAgent,
  requiredInputString,
} from "../provider-runtime.ts";

const dropboxApiBaseUrl = "https://api.dropboxapi.com/2";
const dropboxContentBaseUrl = "https://content.dropboxapi.com/2";
const dropboxFetch = createProviderFetch();
const dropboxMaxSimpleUploadBytes = 150 * 1024 * 1024;
const dropboxContentEndpointPrefixes = [
  "/files/download",
  "/files/export",
  "/files/get_preview",
  "/files/get_thumbnail",
  "/files/get_thumbnail_v2",
  "/files/upload",
  "/files/upload_session",
  "/sharing/get_shared_link_file",
];

type ActionContext = OAuthProviderContext;

type ActionHandler = (input: Record<string, unknown>, context: ActionContext) => Promise<unknown>;

type DropboxUploadSource = {
  bytes: Uint8Array;
  mimeType: string;
};

type SharedLinkFileArg = {
  url: string;
  path?: string;
};

interface DropboxDownloadExpectation {
  fileId: string;
  revision?: string;
}

export const dropboxActionHandlers: ProviderActionHandlers<"dropbox", ActionHandler> = {
  get_current_account(_input, { accessToken, fetcher }) {
    return getCurrentAccount(accessToken, fetcher);
  },
  get_path_roots(_input, { accessToken, fetcher }) {
    return getPathRoots(accessToken, fetcher);
  },
  list_folder(input, { accessToken, fetcher }) {
    return listFolder(input, accessToken, fetcher);
  },
  list_folder_continue(input, { accessToken, fetcher }) {
    return listFolderContinue(input, accessToken, fetcher);
  },
  list_folders(input, context) {
    return listShares(input, context, "list_folders");
  },
  list_folders_continue(input, context) {
    return listShares(input, context, "list_folders", true);
  },
  list_mountable_folders(input, context) {
    return listShares(input, context, "list_mountable_folders");
  },
  list_mountable_folders_continue(input, context) {
    return listShares(input, context, "list_mountable_folders", true);
  },
  list_received_files(input, context) {
    return listShares(input, context, "list_received_files");
  },
  list_received_files_continue(input, context) {
    return listShares(input, context, "list_received_files", true);
  },
  list_file_members(input, { accessToken, fetcher }) {
    return listFileMembers(input, accessToken, fetcher);
  },
  list_file_members_continue(input, { accessToken, fetcher }) {
    return listFileMembersContinue(input, accessToken, fetcher);
  },
  list_folder_members(input, { accessToken, fetcher }) {
    return listFolderMembers(input, accessToken, fetcher);
  },
  list_folder_members_continue(input, { accessToken, fetcher }) {
    return listFolderMembersContinue(input, accessToken, fetcher);
  },
  get_metadata(input, { accessToken, fetcher }) {
    return getMetadata(input, accessToken, fetcher);
  },
  get_received_file_metadata(input, context) {
    return getReceivedFileMetadata(input, context);
  },
  download_file(input, context) {
    return downloadFile(input, context);
  },
  download_received_file(input, context) {
    return downloadReceivedFile(input, context);
  },
  upload_file(input, { accessToken, fetcher }) {
    return uploadFile(input, accessToken, fetcher);
  },
  create_folder(input, { accessToken, fetcher }) {
    return createFolder(input, accessToken, fetcher);
  },
  move(input, { accessToken, fetcher }) {
    return relocate(input, accessToken, fetcher, "move_v2");
  },
  copy(input, { accessToken, fetcher }) {
    return relocate(input, accessToken, fetcher, "copy_v2");
  },
  delete(input, { accessToken, fetcher }) {
    return deletePath(input, accessToken, fetcher);
  },
  create_shared_link(input, { accessToken, fetcher }) {
    return createSharedLink(input, accessToken, fetcher);
  },
  list_shared_links(input, { accessToken, fetcher }) {
    return listSharedLinks(input, accessToken, fetcher);
  },
  search_files(input, { accessToken, fetcher }) {
    return searchFiles(input, accessToken, fetcher);
  },
  search_files_continue(input, { accessToken, fetcher }) {
    return searchFilesContinue(input, accessToken, fetcher);
  },
  get_temporary_link(input, { accessToken, fetcher }) {
    return getTemporaryLink(input, accessToken, fetcher);
  },
  save_url(input, { accessToken, fetcher }) {
    return saveUrl(input, accessToken, fetcher);
  },
  save_url_check_job_status(input, { accessToken, fetcher }) {
    return saveUrlCheckJobStatus(input, accessToken, fetcher);
  },
  list_revisions(input, { accessToken, fetcher }) {
    return listRevisions(input, accessToken, fetcher);
  },
  restore(input, { accessToken, fetcher }) {
    return restoreRevision(input, accessToken, fetcher);
  },
  get_shared_link_metadata(input, { accessToken, fetcher }) {
    return getSharedLinkMetadata(input, accessToken, fetcher);
  },
  get_shared_link_file(input, context) {
    return getSharedLinkFile(input, context);
  },
  modify_shared_link(input, { accessToken, fetcher }) {
    return modifySharedLink(input, accessToken, fetcher);
  },
  revoke_shared_link(input, { accessToken, fetcher }) {
    return revokeSharedLink(input, accessToken, fetcher);
  },
  get_tags(input, { accessToken, fetcher }) {
    return getTags(input, accessToken, fetcher);
  },
};

export const executors: ProviderExecutors = defineOAuthProviderExecutors("dropbox", dropboxActionHandlers);

export const proxy: ProviderProxyExecutor = async (input, context) => {
  try {
    const credential = await requireOAuthCredential(context, "dropbox");
    const endpoint = normalizeProviderProxyEndpoint(input.endpoint);
    const url = createProviderProxyUrl(dropboxProxyBaseUrl(endpoint), endpoint, input.query);
    const headers = normalizeProviderProxyHeaders(input.headers);
    headers.set("authorization", `${credential.tokenType} ${credential.accessToken}`);
    headers.set("user-agent", providerUserAgent);

    const init: RequestInit = {
      method: input.method,
      headers,
      signal: context.signal,
    };
    if (input.body !== undefined) {
      init.body = typeof input.body === "string" ? input.body : JSON.stringify(input.body);
      if (!headers.has("content-type") && typeof input.body !== "string") {
        headers.set("content-type", "application/json");
      }
    }

    const response = await dropboxFetch(url, init);
    if (!response.ok) {
      throw await normalizeDropboxHttpError(response, "Dropbox request failed");
    }

    return { ok: true, response: await readProviderProxyResponse(response) };
  } catch (error) {
    return toProviderProxyError(error, "Dropbox request failed");
  }
};

function dropboxProxyBaseUrl(endpoint: string): string {
  return dropboxContentEndpointPrefixes.some((prefix) => endpoint === prefix || endpoint.startsWith(`${prefix}/`))
    ? dropboxContentBaseUrl
    : dropboxApiBaseUrl;
}

export const credentialValidators: CredentialValidators = {
  async oauth2(input, { fetcher }) {
    const account = await getCurrentAccount(input.accessToken, fetcher);
    return {
      profile: {
        accountId: account.accountId,
        displayName: account.displayName,
      },
      metadata: {
        currentAccount: account,
      },
    };
  },
};

function readCurrentAccount(accessToken: string, fetcher: typeof fetch) {
  return dropboxRpcRequest("users/get_current_account", { accessToken, fetcher });
}

async function getCurrentAccount(accessToken: string, fetcher: typeof fetch) {
  const payload = await readCurrentAccount(accessToken, fetcher);
  const name = asOptionalObject(payload.name) ?? {};
  const team = asOptionalObject(payload.team) ?? {};
  const accountType = asOptionalObject(payload.account_type) ?? {};

  return {
    accountId: requireString(payload.account_id, "dropbox account_id"),
    displayName: requireString(name.display_name, "dropbox name.display_name"),
    abbreviatedName: optionalString(name.abbreviated_name) ?? null,
    givenName: optionalString(name.given_name) ?? null,
    surname: optionalString(name.surname) ?? null,
    email: optionalString(payload.email) ?? null,
    emailVerified: optionalBoolean(payload.email_verified),
    disabled: optionalBoolean(payload.disabled) ?? false,
    locale: optionalString(payload.locale) ?? null,
    country: optionalString(payload.country) ?? null,
    accountType: optionalString(accountType[".tag"]) ?? null,
    teamId: optionalString(team.id) ?? null,
    teamName: optionalString(team.name) ?? null,
  };
}

async function getPathRoots(accessToken: string, fetcher: typeof fetch) {
  const account = await readCurrentAccount(accessToken, fetcher);
  const root = requiredRecord(account.root_info, "dropbox root_info", providerResponseError);
  const kind = root[".tag"];
  if (kind !== "user" && kind !== "team") {
    throw providerResponseError("dropbox returned an unsupported account root type");
  }
  return {
    kind,
    homeNamespaceId: requiredString(root.home_namespace_id, "dropbox home namespace ID", providerResponseError),
    rootNamespaceId: requiredString(root.root_namespace_id, "dropbox root namespace ID", providerResponseError),
    homePath:
      kind === "team" ? requiredRawString(root.home_path, "dropbox team home path", providerResponseError) : null,
  };
}

async function listShares(
  input: Record<string, unknown>,
  { accessToken, fetcher }: ActionContext,
  route: "list_folders" | "list_mountable_folders" | "list_received_files",
  continuePage = false,
) {
  const payload = await dropboxRpcRequest(`sharing/${route}${continuePage ? "/continue" : ""}`, {
    accessToken,
    fetcher,
    pathRoot: dropboxPathRoot(input.pathRoot),
    body: continuePage
      ? { cursor: requiredRawString(input.cursor, "dropbox sharing cursor", providerInputError) }
      : compactObject({ limit: optionalNumber(input.limit) }),
  });
  const entries = objectArray(payload.entries, "dropbox share entries", providerResponseError);
  const cursor =
    payload.cursor == null ? null : requiredRawString(payload.cursor, "dropbox share cursor", providerResponseError);
  if (cursor !== null && !cursor.trim()) {
    throw providerResponseError("dropbox returned an empty share cursor");
  }
  return {
    entries: route === "list_received_files" ? entries.map(mapReceivedFile) : entries.map(mapSharedFolder),
    cursor,
  };
}

function mapReceivedFile(row: Record<string, unknown>) {
  return {
    id: requiredString(row.id, "dropbox received file ID", providerResponseError),
    name: requiredRawString(row.name, "dropbox received file name", providerResponseError),
    pathLower: optionalRawString(row.path_lower) ?? null,
    parentSharedFolderId: optionalString(row.parent_shared_folder_id) ?? null,
  };
}

function mapSharedFolder(row: Record<string, unknown>) {
  const isTeamFolder = optionalBoolean(row.is_team_folder);
  const isInsideTeamFolder = optionalBoolean(row.is_inside_team_folder);
  if (isTeamFolder === undefined || isInsideTeamFolder === undefined) {
    throw providerResponseError("dropbox shared folder is missing team folder flags");
  }
  return {
    sharedFolderId: requiredString(row.shared_folder_id, "dropbox shared folder ID", providerResponseError),
    folderId: optionalString(row.folder_id) ?? null,
    name: requiredRawString(row.name, "dropbox shared folder name", providerResponseError),
    pathLower: optionalRawString(row.path_lower) ?? null,
    isTeamFolder,
    isInsideTeamFolder,
  };
}

async function listFolder(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const pathRoot = dropboxPathRoot(input.pathRoot);
  const payload = await dropboxRpcRequest("files/list_folder", {
    accessToken,
    fetcher,
    pathRoot,
    body: compactObject({
      path: optionalRawString(input.path) ?? "",
      recursive: optionalBoolean(input.recursive),
      include_deleted: optionalBoolean(input.includeDeleted),
      include_mounted_folders: optionalBoolean(input.includeMountedFolders),
      include_has_explicit_shared_members: optionalBoolean(input.includeHasExplicitSharedMembers),
      limit: optionalNumber(input.limit),
    }),
  });

  return normalizeListFolderResult(payload, pathRoot !== undefined);
}

async function listFolderContinue(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const pathRoot = dropboxPathRoot(input.pathRoot);
  const payload = await dropboxRpcRequest("files/list_folder/continue", {
    accessToken,
    fetcher,
    pathRoot,
    body: {
      cursor: requireString(input.cursor, "dropbox list_folder cursor"),
    },
  });

  return normalizeListFolderResult(payload, pathRoot !== undefined);
}

function normalizeListFolderResult(payload: Record<string, unknown>, scoped: boolean) {
  const hasMore = optionalBoolean(payload.has_more);
  if (scoped && hasMore === undefined) {
    throw providerResponseError("dropbox scoped folder listing is missing has_more");
  }
  const entries = scoped
    ? objectArray(payload.entries, "dropbox scoped folder entries", providerResponseError)
    : readObjectArray(payload.entries);
  return {
    entries: entries.map(scoped ? mapScopedFolderEntry : mapDropboxMetadata),
    cursor: requireString(payload.cursor, "dropbox cursor"),
    hasMore: hasMore ?? false,
  };
}

function mapScopedFolderEntry(row: Record<string, unknown>) {
  const tag = row[".tag"];
  if ((tag !== "file" && tag !== "folder" && tag !== "deleted") || !optionalRawString(row.name)) {
    throw providerResponseError("dropbox scoped folder listing returned invalid entry metadata");
  }
  if (tag !== "deleted" && !optionalString(row.id)) {
    throw providerResponseError("dropbox scoped folder listing returned an entry without an ID");
  }
  return mapDropboxMetadata(row);
}

async function listFileMembers(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("sharing/list_file_members", {
    accessToken,
    fetcher,
    pathRoot: dropboxPathRoot(input.pathRoot),
    body: compactObject({
      file: requiredRawString(input.file, "dropbox file", providerInputError),
      include_inherited: optionalBoolean(input.includeInherited),
      limit: optionalNumber(input.limit),
    }),
  });
  return normalizeMembers(payload);
}

async function listFileMembersContinue(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("sharing/list_file_members/continue", {
    accessToken,
    fetcher,
    pathRoot: dropboxPathRoot(input.pathRoot),
    body: { cursor: requireString(input.cursor, "dropbox file members cursor") },
  });
  return normalizeMembers(payload);
}

async function listFolderMembers(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("sharing/list_folder_members", {
    accessToken,
    fetcher,
    pathRoot: dropboxPathRoot(input.pathRoot),
    body: compactObject({
      shared_folder_id: requireString(input.sharedFolderId, "dropbox shared folder ID"),
      path: optionalRawString(input.path),
      limit: optionalNumber(input.limit),
    }),
  });
  return normalizeMembers(payload);
}

async function listFolderMembersContinue(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("sharing/list_folder_members/continue", {
    accessToken,
    fetcher,
    pathRoot: dropboxPathRoot(input.pathRoot),
    body: { cursor: requireString(input.cursor, "dropbox folder members cursor") },
  });
  return normalizeMembers(payload);
}

function normalizeMembers(payload: Record<string, unknown>) {
  // Missing member arrays must not turn a malformed ACL response into a complete empty ACL.
  return {
    users: objectArray(payload.users, "dropbox users", providerResponseError),
    groups: objectArray(payload.groups, "dropbox groups", providerResponseError),
    invitees: objectArray(payload.invitees, "dropbox invitees", providerResponseError),
    cursor: payload.cursor == null ? null : requireString(payload.cursor, "dropbox members cursor"),
  };
}

async function getMetadata(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("files/get_metadata", {
    accessToken,
    fetcher,
    pathRoot: dropboxPathRoot(input.pathRoot),
    body: compactObject({
      path: requiredRawString(input.path, "dropbox metadata path", providerInputError),
      include_deleted: optionalBoolean(input.includeDeleted),
      include_has_explicit_shared_members: optionalBoolean(input.includeHasExplicitSharedMembers),
    }),
  });

  return {
    metadata: mapDropboxMetadata(payload),
  };
}

/**
 * Serialize a `Dropbox-API-Arg` header value.
 *
 * Dropbox requires this header to be ASCII: its own docs say `0x7F` and every
 * non-ASCII character must be escaped as `\uXXXX`, which is also the range the
 * official JS SDK escapes. `JSON.stringify` does not escape, and Node's `Headers`
 * refuses a value outside ByteString, so a path containing any non-ASCII
 * character threw `TypeError: Cannot convert argument to a ByteString` inside
 * the runtime BEFORE the request was made. `provider-runtime.ts`'s fallback
 * then reported it as a bare `internal_error`, discarding the cause.
 *
 * Measured 2026-09-18 against a real account: `/kkndme 天涯.pdf` failed in 1ms
 * with no network call, while ASCII-path siblings downloaded in ~400ms. Dropbox
 * itself accepts either spelling on the wire; only the header build was broken.
 */
function dropboxApiArg(arg: unknown): string {
  return JSON.stringify(arg).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

async function downloadFile(input: Record<string, unknown>, context: ActionContext) {
  const { accessToken, fetcher, transitFiles } = context;
  if (!transitFiles) {
    throw new ProviderRequestError(400, "dropbox download_file requires local transit file storage");
  }
  const response = await fetcher(`${dropboxContentBaseUrl}/files/download`, {
    method: "POST",
    headers: {
      ...dropboxAuthHeaders(accessToken, dropboxPathRoot(input.pathRoot)),
      "Dropbox-API-Arg": dropboxApiArg({
        path: requiredRawString(input.path, "dropbox download path", providerInputError),
      }),
    },
    signal: context.signal,
  });

  if (!response.ok) {
    throw await normalizeDropboxHttpError(response, "dropbox download failed");
  }

  return storeDropboxDownload(input, response, transitFiles, "download_file");
}

async function downloadReceivedFile(input: Record<string, unknown>, context: ActionContext) {
  const { transitFiles } = context;
  if (!transitFiles) {
    throw providerInputError("dropbox download_received_file requires local transit file storage");
  }
  const fileId = requiredInputString(input.fileId, "dropbox received file ID");
  const pathRoot = dropboxPathRoot(input.pathRoot);
  const url = await resolveReceivedFileLink(fileId, context, pathRoot);
  const response = await requestSharedLinkFile({ url }, context, pathRoot, true);
  return storeDropboxDownload(input, response, transitFiles, "download_received_file", {
    fileId,
    revision: optionalRawString(input.expectedRevision),
  });
}

async function getReceivedFileMetadata(input: Record<string, unknown>, context: ActionContext) {
  const { accessToken, fetcher } = context;
  const fileId = requiredInputString(input.fileId, "dropbox received file ID");
  const pathRoot = dropboxPathRoot(input.pathRoot);
  const url = await resolveReceivedFileLink(fileId, context, pathRoot);
  const metadata = await dropboxRpcRequest("sharing/get_shared_link_metadata", {
    accessToken,
    fetcher,
    pathRoot,
    privateLink: true,
    body: { url },
  });
  if (metadata[".tag"] !== "file" || metadata.id !== fileId) {
    throw providerResponseError("dropbox shared link yielded metadata for a different file");
  }
  const sizeBytes = optionalNumber(metadata.size);
  if (sizeBytes === undefined || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw providerResponseError("dropbox shared link yielded an invalid file size");
  }
  return {
    metadata: {
      id: fileId,
      name: requiredRawString(metadata.name, "dropbox received file name", providerResponseError),
      rev: requiredString(metadata.rev, "dropbox received file revision", providerResponseError),
      serverModified: requiredString(metadata.server_modified, "dropbox file modification time", providerResponseError),
      sizeBytes,
    },
  };
}

async function resolveReceivedFileLink(fileId: string, context: ActionContext, pathRoot?: string) {
  const { accessToken, fetcher } = context;
  const metadata = await dropboxRpcRequest("sharing/get_file_metadata", {
    accessToken,
    fetcher,
    pathRoot,
    privateLink: true,
    body: { file: fileId },
  });
  if (metadata.id !== fileId) {
    throw providerResponseError("dropbox returned shared metadata for a different file");
  }
  // Dropbox resolves this link at its content endpoint. The connector never visits it.
  return requiredString(metadata.preview_url, "dropbox received file preview URL", providerResponseError);
}

async function uploadFile(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const source = resolveUploadContent(input);
  if (source.bytes.byteLength > dropboxMaxSimpleUploadBytes) {
    throw new ProviderRequestError(400, "dropbox upload_file only supports files up to 150 MiB in this first pass");
  }

  const path = requireString(input.path, "dropbox upload path");
  const mode = optionalString(input.mode) ?? "add";
  const updateRev = optionalString(input.updateRev);
  const arg = compactObject({
    path,
    mode: normalizeWriteMode(mode, updateRev),
    autorename: optionalBoolean(input.autorename),
    client_modified: optionalString(input.clientModified),
    mute: optionalBoolean(input.mute),
    strict_conflict: optionalBoolean(input.strictConflict),
    content_hash: optionalString(input.contentHash),
  });

  const response = await fetcher(`${dropboxContentBaseUrl}/files/upload`, {
    method: "POST",
    headers: {
      ...dropboxAuthHeaders(accessToken),
      "Content-Type": source.mimeType || "application/octet-stream",
      "Dropbox-API-Arg": dropboxApiArg(arg),
    },
    body: Buffer.from(source.bytes),
  });

  if (!response.ok) {
    throw await normalizeDropboxHttpError(response, "dropbox upload failed");
  }

  const payload = await readJsonRecord(response);
  return {
    metadata: mapDropboxMetadata(payload),
  };
}

async function createFolder(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("files/create_folder_v2", {
    accessToken,
    fetcher,
    body: compactObject({
      path: requireString(input.path, "dropbox folder path"),
      autorename: optionalBoolean(input.autorename),
    }),
  });

  return {
    metadata: mapDropboxMetadata(asObject(payload.metadata)),
  };
}

async function relocate(
  input: Record<string, unknown>,
  accessToken: string,
  fetcher: typeof fetch,
  route: "move_v2" | "copy_v2",
) {
  const payload = await dropboxRpcRequest(`files/${route}`, {
    accessToken,
    fetcher,
    body: compactObject({
      from_path: requireString(input.fromPath, "dropbox fromPath"),
      to_path: requireString(input.toPath, "dropbox toPath"),
      autorename: optionalBoolean(input.autorename),
      allow_ownership_transfer: optionalBoolean(input.allowOwnershipTransfer),
    }),
  });

  return {
    metadata: mapDropboxMetadata(asObject(payload.metadata)),
  };
}

async function deletePath(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("files/delete_v2", {
    accessToken,
    fetcher,
    body: compactObject({
      path: requireString(input.path, "dropbox delete path"),
      parent_rev: optionalString(input.parentRev),
    }),
  });

  return {
    metadata: mapDropboxMetadata(asObject(payload.metadata)),
  };
}

async function createSharedLink(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const settings = compactObject({
    requested_visibility: optionalString(input.requestedVisibility),
    audience: optionalString(input.audience),
    access: optionalString(input.access),
    allow_download: optionalBoolean(input.allowDownload),
    password: optionalString(input.password),
    expires: optionalString(input.expiresAt),
  });

  const payload = await dropboxRpcRequest("sharing/create_shared_link_with_settings", {
    accessToken,
    fetcher,
    body: compactObject({
      path: requireString(input.path, "dropbox shared link path"),
      settings: Object.keys(settings).length > 0 ? settings : undefined,
    }),
  });

  return {
    link: mapDropboxMetadata(payload),
  };
}

async function listSharedLinks(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("sharing/list_shared_links", {
    accessToken,
    fetcher,
    body: compactObject({
      path: optionalString(input.path),
      cursor: optionalString(input.cursor),
      direct_only: optionalBoolean(input.directOnly),
    }),
  });

  return {
    links: readObjectArray(payload.links).map(mapDropboxMetadata),
    cursor: optionalString(payload.cursor) ?? null,
    hasMore: optionalBoolean(payload.has_more) ?? false,
  };
}

async function searchFiles(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const options = compactObject({
    path: optionalString(input.path),
    max_results: optionalNumber(input.maxResults),
    file_status: optionalString(input.fileStatus),
    filename_only: optionalBoolean(input.filenameOnly),
    file_categories: readStringArray(input.fileCategories),
    file_extensions: readStringArray(input.fileExtensions),
    order_by: optionalString(input.orderBy),
  });

  const payload = await dropboxRpcRequest("files/search_v2", {
    accessToken,
    fetcher,
    body: compactObject({
      query: requireString(input.query, "dropbox search query"),
      options: Object.keys(options).length > 0 ? options : undefined,
      match_field_options:
        optionalBoolean(input.includeHighlights) === true
          ? {
              include_highlights: true,
            }
          : undefined,
    }),
  });

  return normalizeSearchResult(payload);
}

async function searchFilesContinue(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("files/search/continue_v2", {
    accessToken,
    fetcher,
    body: {
      cursor: requireString(input.cursor, "dropbox search cursor"),
    },
  });

  return normalizeSearchResult(payload);
}

function normalizeSearchResult(payload: Record<string, unknown>) {
  return {
    matches: readObjectArray(payload.matches).map((match) => {
      const metadata = asOptionalObject(match.metadata) ?? {};
      return {
        matchType: optionalString(asOptionalObject(match.match_type)?.[".tag"]) ?? "unknown",
        metadata: mapDropboxMetadata(asOptionalObject(metadata.metadata) ?? metadata),
        highlightSpans: readObjectArray(match.highlight_spans),
      };
    }),
    cursor: optionalString(payload.cursor) ?? null,
    hasMore: optionalBoolean(payload.has_more) ?? false,
  };
}

async function getTemporaryLink(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("files/get_temporary_link", {
    accessToken,
    fetcher,
    body: {
      path: requireString(input.path, "dropbox temporary link path"),
    },
  });

  return {
    metadata: mapDropboxMetadata(asObject(payload.metadata)),
    link: requireString(payload.link, "dropbox temporary link"),
  };
}

async function saveUrl(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("files/save_url", {
    accessToken,
    fetcher,
    body: {
      path: requireString(input.path, "dropbox save_url path"),
      url: requireString(input.url, "dropbox save_url url"),
    },
  });

  return normalizeSaveUrlResult(payload);
}

async function saveUrlCheckJobStatus(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("files/save_url/check_job_status", {
    accessToken,
    fetcher,
    body: {
      async_job_id: requireString(input.asyncJobId, "dropbox save_url asyncJobId"),
    },
  });

  return normalizeSaveUrlResult(payload);
}

function normalizeSaveUrlResult(payload: Record<string, unknown>) {
  const tag = optionalString(payload[".tag"]) ?? "unknown";
  const metadata =
    asOptionalObject(payload.complete) ?? asOptionalObject(payload.metadata) ?? (tag === "complete" ? payload : null);
  return {
    tag,
    asyncJobId: optionalString(payload.async_job_id) ?? null,
    metadata: metadata ? mapDropboxMetadata(metadata) : null,
    failure: asOptionalObject(payload.failed) ?? asOptionalObject(payload.failure) ?? null,
  };
}

async function listRevisions(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("files/list_revisions", {
    accessToken,
    fetcher,
    body: compactObject({
      path: requireString(input.path, "dropbox list_revisions path"),
      mode: optionalString(input.mode),
      before_rev: optionalString(input.beforeRev),
      limit: optionalNumber(input.limit),
    }),
  });

  return {
    entries: readObjectArray(payload.entries).map(mapDropboxMetadata),
    isDeleted: optionalBoolean(payload.is_deleted) ?? false,
    serverDeleted: optionalString(payload.server_deleted) ?? null,
    hasMore: optionalBoolean(payload.has_more) ?? false,
  };
}

async function restoreRevision(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("files/restore", {
    accessToken,
    fetcher,
    body: {
      path: requireString(input.path, "dropbox restore path"),
      rev: requireString(input.rev, "dropbox restore rev"),
    },
  });

  return {
    metadata: mapDropboxMetadata(payload),
  };
}

async function getSharedLinkMetadata(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const payload = await dropboxRpcRequest("sharing/get_shared_link_metadata", {
    accessToken,
    fetcher,
    body: compactObject({
      url: requireString(input.url, "dropbox shared link url"),
      path: optionalString(input.path),
    }),
  });

  return {
    link: mapDropboxMetadata(payload),
  };
}

async function getSharedLinkFile(input: Record<string, unknown>, context: ActionContext) {
  const { transitFiles } = context;
  if (!transitFiles) {
    throw new ProviderRequestError(400, "dropbox get_shared_link_file requires local transit file storage");
  }

  const arg: SharedLinkFileArg = {
    url: requireString(input.url, "dropbox shared link url"),
    path: optionalString(input.path),
  };
  const response = await requestSharedLinkFile(arg, context);
  return storeDropboxDownload(input, response, transitFiles, "get_shared_link_file");
}

async function requestSharedLinkFile(
  arg: SharedLinkFileArg,
  context: ActionContext,
  pathRoot?: string,
  privateLink = false,
) {
  const { accessToken, fetcher } = context;
  const response = await fetcher(`${dropboxContentBaseUrl}/sharing/get_shared_link_file`, {
    method: "POST",
    headers: {
      ...dropboxAuthHeaders(accessToken, pathRoot),
      "Dropbox-API-Arg": dropboxApiArg(arg),
    },
    signal: context.signal,
  });

  if (!response.ok) {
    throw await normalizeDropboxHttpError(response, "dropbox shared link file download failed", privateLink);
  }

  return response;
}

async function storeDropboxDownload(
  input: Record<string, unknown>,
  response: Response,
  transitFiles: TransitFileWriter,
  actionName: "download_file" | "get_shared_link_file" | "download_received_file",
  expected?: DropboxDownloadExpectation,
): Promise<unknown> {
  const normalizedMetadata = mapDropboxMetadata(parseDropboxApiResultHeader(response));
  if (normalizedMetadata.tag !== "file") {
    throw new ProviderRequestError(400, `dropbox ${actionName} requires a file`);
  }

  const fileId = normalizedMetadata.id;
  if (!fileId) {
    throw new ProviderRequestError(502, "dropbox download metadata is missing file id");
  }
  if (expected && fileId !== expected.fileId) {
    await response.body?.cancel();
    throw providerResponseError("dropbox shared link yielded a different file");
  }
  if (expected?.revision !== undefined && normalizedMetadata.rev !== expected.revision) {
    await response.body?.cancel();
    throw providerResponseError("dropbox received file revision does not match the requested revision");
  }
  const remoteName = normalizedMetadata.name;
  if (!remoteName) {
    throw new ProviderRequestError(502, "dropbox download metadata is missing file name");
  }
  const transitName = optionalString(input.fileName) ?? remoteName;
  if (normalizedMetadata.sizeBytes !== null && normalizedMetadata.sizeBytes > transitFiles.maxBytes) {
    throw new ProviderRequestError(413, `Dropbox download exceeds ${transitFiles.maxBytes} bytes`);
  }

  const mimeType = optionalString(response.headers.get("content-type")) ?? "application/octet-stream";
  const file = await storeResponseInTransit(response, transitFiles, {
    name: transitName,
    mimeType,
    fieldName: "Dropbox download",
    createError: (message) => new ProviderRequestError(413, message),
  });

  return {
    fileId,
    name: remoteName,
    mimeType,
    sizeBytes: file.sizeBytes,
    file,
  };
}

async function modifySharedLink(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const settings = compactObject({
    requested_visibility: optionalString(input.requestedVisibility),
    audience: optionalString(input.audience),
    access: optionalString(input.access),
    allow_download: optionalBoolean(input.allowDownload),
    link_password: optionalString(input.password),
    expires: optionalString(input.expiresAt),
  });

  const payload = await dropboxRpcRequest("sharing/modify_shared_link_settings", {
    accessToken,
    fetcher,
    body: compactObject({
      url: requireString(input.url, "dropbox shared link url"),
      settings,
      remove_expiration: optionalBoolean(input.removeExpiration),
    }),
  });

  return {
    link: mapDropboxMetadata(payload),
  };
}

async function revokeSharedLink(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  await dropboxRpcRequest("sharing/revoke_shared_link", {
    accessToken,
    fetcher,
    body: {
      url: requireString(input.url, "dropbox shared link url"),
    },
    allowEmptyResponse: true,
  });

  return {
    revoked: true,
  };
}

async function getTags(input: Record<string, unknown>, accessToken: string, fetcher: typeof fetch) {
  const paths = readStringArray(input.paths);
  if (!paths) {
    throw new ProviderRequestError(400, "dropbox get_tags requires at least one path");
  }

  const payload = await dropboxRpcRequest("files/tags/get", {
    accessToken,
    fetcher,
    body: {
      paths,
    },
  });

  return {
    pathsToTags: readObjectArray(payload.paths_to_tags).map((entry) => ({
      path: requireString(entry.path, "dropbox tag path"),
      tags: readObjectArray(entry.tags).map((tag) => ({
        tag: optionalString(tag[".tag"]) ?? "unknown",
        tagText: optionalString(tag.tag_text) ?? null,
      })),
    })),
  };
}

async function dropboxRpcRequest(
  path: string,
  input: {
    accessToken: string;
    fetcher: typeof fetch;
    body?: Record<string, unknown>;
    allowEmptyResponse?: boolean;
    pathRoot?: string;
    privateLink?: boolean;
  },
) {
  const response = await input.fetcher(`${dropboxApiBaseUrl}/${path}`, {
    method: "POST",
    headers: {
      ...dropboxAuthHeaders(input.accessToken, input.pathRoot),
      ...(input.body ? { "content-type": "application/json" } : {}),
    },
    ...(input.body ? { body: JSON.stringify(input.body) } : {}),
  });

  if (!response.ok) {
    throw await normalizeDropboxHttpError(response, `dropbox ${path} failed`, input.privateLink);
  }

  if (input.allowEmptyResponse) {
    return await readJsonRecordOrEmpty(response);
  }
  return await readJsonRecord(response);
}

function dropboxPathRoot(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const root = requiredRecord(value, "dropbox pathRoot", providerInputError);
  switch (root.kind) {
    case "home":
      return JSON.stringify({ ".tag": "home" });
    case "root":
      return JSON.stringify({ ".tag": "root", root: requiredInputString(root.namespaceId, "dropbox namespace ID") });
    case "namespace_id":
      return JSON.stringify({
        ".tag": "namespace_id",
        namespace_id: requiredInputString(root.namespaceId, "dropbox namespace ID"),
      });
    default:
      throw providerInputError("dropbox pathRoot has an unsupported kind");
  }
}

function dropboxAuthHeaders(accessToken: string, pathRoot?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
  };
  if (pathRoot !== undefined) headers["Dropbox-API-Path-Root"] = pathRoot;
  return headers;
}

async function normalizeDropboxHttpError(response: Response, fallbackMessage: string, privateLink = false) {
  const contentType = response.headers.get("content-type") ?? "";
  const responseText = await response.text();
  let body: unknown = responseText;

  if (contentType.includes("application/json")) {
    try {
      body = JSON.parse(responseText) as unknown;
    } catch {
      // Dropbox error bodies may not match their declared Content-Type, so preserve the raw text.
    }
  }

  const payload = asOptionalObject(body);
  const tag = asOptionalString(asOptionalObject(payload?.error)?.[".tag"]);
  // Sharing failures can echo a link. For account-discovered files expose only the native error tag.
  if (privateLink) body = tag && /^[a-z_]+$/.test(tag) ? { error: { ".tag": tag } } : null;
  return new ProviderRequestError(
    response.status >= 500 ? 502 : response.status,
    resolveDropboxErrorMessage(body, fallbackMessage),
    {
      upstreamStatus: response.status,
      requestId: response.headers.get("x-dropbox-request-id"),
      body,
    },
  );
}

function resolveDropboxErrorMessage(body: unknown, fallbackMessage: string) {
  const payload = asOptionalObject(body);
  const errorSummary = asOptionalString(payload?.error_summary);
  if (errorSummary) {
    return errorSummary;
  }

  const errorTag = asOptionalString(asOptionalObject(payload?.error)?.[".tag"]);
  if (errorTag) {
    return errorTag;
  }

  if (typeof body === "string" && body.trim()) return body.trim();
  return fallbackMessage;
}

function parseDropboxApiResultHeader(response: Response) {
  const raw = response.headers.get("dropbox-api-result");
  if (!raw) {
    throw new ProviderRequestError(502, "dropbox download response is missing dropbox-api-result");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProviderRequestError(502, "dropbox download metadata is not valid JSON");
  }

  return asObject(parsed);
}

function mapDropboxMetadata(value: unknown) {
  const record = asObject(value);
  return {
    tag: resolveDropboxMetadataTag(record),
    name: optionalRawString(record.name) ?? "",
    id: optionalString(record.id) ?? null,
    pathDisplay: optionalRawString(record.path_display) ?? null,
    pathLower: optionalRawString(record.path_lower) ?? null,
    clientModified: optionalString(record.client_modified) ?? null,
    serverModified: optionalString(record.server_modified) ?? null,
    rev: optionalString(record.rev) ?? null,
    sizeBytes: optionalNumber(record.size) ?? null,
    isDownloadable: optionalBoolean(record.is_downloadable) ?? null,
    contentHash: optionalString(record.content_hash) ?? null,
    url: optionalString(record.url) ?? null,
    expiresAt: optionalString(record.expires) ?? null,
    sharingInfo: asOptionalObject(record.sharing_info) ?? null,
    hasExplicitSharedMembers: optionalBoolean(record.has_explicit_shared_members) ?? null,
    linkPermissions: asOptionalObject(record.link_permissions) ?? null,
  };
}

function resolveDropboxMetadataTag(record: Record<string, unknown>) {
  const explicitTag = optionalString(record[".tag"]);
  if (explicitTag) {
    return explicitTag;
  }
  if (
    optionalBoolean(record.is_downloadable) !== undefined ||
    optionalString(record.rev) ||
    optionalString(record.content_hash) ||
    optionalNumber(record.size) !== undefined
  ) {
    return "file";
  }
  return "unknown";
}

async function readJsonRecord(response: Response) {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new ProviderRequestError(502, "dropbox returned invalid JSON");
  }

  return asObject(parsed);
}

async function readJsonRecordOrEmpty(response: Response) {
  const text = await response.text();
  if (!text.trim()) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ProviderRequestError(502, "dropbox returned invalid JSON");
  }

  if (parsed == null) {
    return {};
  }
  return asObject(parsed);
}

function requireString(value: unknown, fieldName: string) {
  const resolved = optionalString(value);
  if (!resolved) {
    throw new ProviderRequestError(502, `${fieldName} is missing`);
  }
  return resolved;
}

function asObject(value: unknown): Record<string, unknown> {
  return requiredRecord(value, "object input", (message) => new ProviderRequestError(502, message));
}

function optionalString(value: unknown) {
  return asOptionalString(value);
}

function readObjectArray(value: unknown) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item) => item && typeof item === "object" && !Array.isArray(item)) as Array<
    Record<string, unknown>
  >;
}

function readStringArray(value: unknown) {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const strings = value.filter((item): item is string => typeof item === "string" && item !== "");
  return strings.length > 0 ? strings : undefined;
}

function normalizeWriteMode(mode: string, updateRev: string | undefined) {
  if (mode === "overwrite") {
    return "overwrite";
  }
  if (mode === "update") {
    return {
      ".tag": "update",
      update: updateRev,
    };
  }
  return "add";
}

function resolveUploadContent(input: Record<string, unknown>) {
  const inlineText = input.text != null ? String(input.text) : undefined;
  const contentBase64 = optionalString(input.contentBase64);
  const sourceCount = Number(inlineText !== undefined) + Number(contentBase64 != null);

  if (sourceCount !== 1) {
    throw new ProviderRequestError(400, "exactly one of text or contentBase64 is required");
  }

  if (inlineText !== undefined) {
    return {
      bytes: Uint8Array.from(Buffer.from(inlineText)),
      mimeType: optionalString(input.mimeType) ?? "application/octet-stream",
    } satisfies DropboxUploadSource;
  }

  return {
    bytes: decodeBase64Content(contentBase64 ?? ""),
    mimeType: optionalString(input.mimeType) ?? "application/octet-stream",
  } satisfies DropboxUploadSource;
}

function decodeBase64Content(value: string) {
  try {
    return Uint8Array.from(Buffer.from(value, "base64"));
  } catch {
    throw new ProviderRequestError(400, "contentBase64 must be valid base64");
  }
}
