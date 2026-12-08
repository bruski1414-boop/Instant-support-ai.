const { readTextLimited, fetchMicrosoftDownload } = require("./storage-security");
const { createStorageTokenManager } = require("./storage-token-manager");

const PROVIDERS = {
  google: {
    token: "https://oauth2.googleapis.com/token",
    scope: "openid email https://www.googleapis.com/auth/drive.readonly",
  },
  microsoft: {
    token: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    scope: "offline_access User.Read Files.Read.All Sites.Read.All",
  },
};

function parseSourceReference(value) {
  if (typeof value !== "string" || value.length > 1200) throw new Error("Invalid hotel knowledge source reference.");
  const separator = value.indexOf(":");
  if (separator < 1) throw new Error("Invalid hotel knowledge source reference.");
  const provider = value.slice(0, separator);
  const reference = value.slice(separator + 1);
  if (provider === "google") {
    if (!reference || reference.length > 500) throw new Error("Invalid Google Drive source reference.");
    return { provider, fileId: reference, siteId: "" };
  }
  if (provider === "microsoft") {
    // Legacy imports used a plain item ID and therefore refer to the connected user's OneDrive.
    if (reference && !reference.startsWith("v1.")) {
      if (reference.length > 500) throw new Error("Invalid Microsoft source reference.");
      return { provider, fileId: reference, siteId: "" };
    }
    if (!reference.startsWith("v1.")) throw new Error("Invalid Microsoft source reference.");
    let parsed;
    try { parsed = JSON.parse(Buffer.from(reference.slice(3), "base64url").toString("utf8")); }
    catch { throw new Error("Invalid Microsoft source reference."); }
    if (!parsed || typeof parsed.fileId !== "string" || !parsed.fileId || parsed.fileId.length > 500 ||
        typeof parsed.siteId !== "string" || parsed.siteId.length > 300) {
      throw new Error("Invalid Microsoft source reference.");
    }
    return { provider, fileId: parsed.fileId, siteId: parsed.siteId };
  }
  throw new Error("Unsupported hotel knowledge source provider.");
}

function encodeMicrosoftSourceReference(fileId, siteId = "") {
  if (typeof fileId !== "string" || !fileId || fileId.length > 500 ||
      typeof siteId !== "string" || siteId.length > 300) throw new Error("Invalid Microsoft source details.");
  return "microsoft:v1." + Buffer.from(JSON.stringify({ fileId, siteId }), "utf8").toString("base64url");
}

function createStorageKnowledgeReader({ db, fetchImpl = globalThis.fetch, encryptionKey = process.env.STORAGE_TOKEN_ENCRYPTION_KEY || "" }) {
  if (!db || typeof db.query !== "function") throw new Error("A database client is required.");
  if (typeof fetchImpl !== "function") throw new Error("A fetch implementation is required.");
  const tokenManager = createStorageTokenManager({
    db,
    encryptionKey,
    fetchImpl,
    providers: {
      google: {
        tokenUrl: PROVIDERS.google.token,
        clientId: () => process.env.GOOGLE_OAUTH_CLIENT_ID,
        clientSecret: () => process.env.GOOGLE_OAUTH_CLIENT_SECRET,
      },
      microsoft: {
        tokenUrl: PROVIDERS.microsoft.token,
        scope: PROVIDERS.microsoft.scope,
        clientId: () => process.env.MICROSOFT_OAUTH_CLIENT_ID,
        clientSecret: () => process.env.MICROSOFT_OAUTH_CLIENT_SECRET,
      },
    },
  });
  const accessToken = tokenManager.accessToken;

  async function read({ organizationId, sourceReference }) {
    if (typeof organizationId !== "string" || !organizationId) throw new Error("Hotel context is required.");
    const source = parseSourceReference(sourceReference);
    const token = await accessToken(organizationId, source.provider);
    const headers = { authorization: "Bearer " + token };
    let metadata;
    let contentResponse;

    if (source.provider === "google") {
      const metaUrl = new URL("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(source.fileId));
      metaUrl.searchParams.set("fields", "id,name,mimeType,modifiedTime,md5Checksum,webViewLink");
      const metaResponse = await fetchImpl(metaUrl, { headers, signal: AbortSignal.timeout(12000) });
      metadata = await metaResponse.json().catch(() => ({}));
      if (!metaResponse.ok || metadata.id !== source.fileId ||
          !["text/plain", "application/vnd.google-apps.document"].includes(metadata.mimeType)) {
        throw new Error("The linked Google document is unavailable or no longer an approved file type.");
      }
      const exportMode = metadata.mimeType === "application/vnd.google-apps.document";
      const contentUrl = exportMode
        ? "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(source.fileId) + "/export?mimeType=text/plain"
        : "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(source.fileId) + "?alt=media";
      contentResponse = await fetchImpl(contentUrl, { headers, signal: AbortSignal.timeout(20000) });
    } else {
      const driveBase = source.siteId
        ? "https://graph.microsoft.com/v1.0/sites/" + encodeURIComponent(source.siteId) + "/drive"
        : "https://graph.microsoft.com/v1.0/me/drive";
      const metaUrl = driveBase + "/items/" + encodeURIComponent(source.fileId) + "?$select=id,name,file,webUrl,lastModifiedDateTime,eTag";
      const metaResponse = await fetchImpl(metaUrl, { headers, signal: AbortSignal.timeout(12000) });
      metadata = await metaResponse.json().catch(() => ({}));
      if (!metaResponse.ok || metadata.id !== source.fileId || metadata.file?.mimeType !== "text/plain") {
        throw new Error("The linked Microsoft document is unavailable or no longer an approved file type.");
      }
      const response = await fetchImpl(driveBase + "/items/" + encodeURIComponent(source.fileId) + "/content", {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
      });
      if (response.status === 200) contentResponse = response;
      else if ([302, 303].includes(response.status)) {
        const location = response.headers.get("location");
        if (!location) throw new Error("Microsoft storage returned an invalid download redirect.");
        contentResponse = await fetchMicrosoftDownload(location, { signal: AbortSignal.timeout(20000) }, fetchImpl);
      } else throw new Error("The linked Microsoft document could not be downloaded.");
    }

    const content = await readTextLimited(contentResponse);
    if (!content.trim()) throw new Error("The linked hotel document is empty.");
    return {
      provider: source.provider,
      sourceId: source.fileId,
      title: String(metadata.name || "Hotel document").slice(0, 160),
      content: content.trim(),
      modifiedAt: metadata.modifiedTime || metadata.lastModifiedDateTime || null,
      version: metadata.modifiedTime || metadata.md5Checksum || metadata.eTag || metadata.lastModifiedDateTime || null,
      webUrl: typeof metadata.webViewLink === "string" ? metadata.webViewLink : (typeof metadata.webUrl === "string" ? metadata.webUrl : ""),
    };
  }

  return { read };
}

module.exports = { createStorageKnowledgeReader, parseSourceReference, encodeMicrosoftSourceReference };
