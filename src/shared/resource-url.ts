// Normalize links at input boundaries. Existing validators handle GIDs,
// aliases, and command-specific literals such as "me" and "null".
const webPaths = {
  projects:
    /^\/(?:0|1\/\d+\/project)\/(\d+)(?:\/(?:(?:list|board|timeline|calendar|overview|dashboard|workflow|messages|files)(?:\/\d+)?|view\/\d+))?\/?$/,
  workspaces: /^\/1\/(\d+)(?:\/home)?\/?$/,
  sections: /^\/1\/\d+\/project\/\d+\/(?:list\/)?section\/(\d+)\/?$/,
  users: /^\/(?:0|1\/\d+)\/(?:profile|user)\/(\d+)\/?$/,
  stories:
    /^\/1\/\d+\/(?:(?:(?:project\/\d+|home)\/)?task\/\d+\/(?:comment|story)|inbox\/\d+\/item\/\d+\/story)\/(\d+)\/?$/,
  attachments: /^\/1\/\d+\/(?:project\/\d+\/)?task\/\d+\/attachment\/(\d+)\/?$/,
} as const;

type Resource = keyof typeof webPaths | "tasks" | "custom_fields";

const webResourceGid = (resource: Resource, url: URL): string | undefined => {
  if (resource === "tasks" || resource === "custom_fields") return undefined;
  if (resource === "attachments" && url.pathname === "/app/asana/-/get_asset") {
    const gid = url.searchParams.get("asset_id") ?? "";
    return /^\d+$/.test(gid) ? gid : undefined;
  }
  return webPaths[resource].exec(url.pathname)?.[1];
};

export const resourceIdentifier =
  (resource: Resource) =>
  (input: string): string => {
    if (!input.startsWith("https://app.asana.com/")) return input;
    const url = URL.parse(input);
    if (!url) return input;
    const api = /^\/api\/1\.0\/([a-z_]+)\/(\d+)\/?$/.exec(url.pathname);
    if (api) return api[1] === resource ? api[2]! : input;
    return webResourceGid(resource, url) ?? input;
  };
