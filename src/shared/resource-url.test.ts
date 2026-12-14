import { expect, test } from "bun:test";
import { resourceIdentifier } from "./resource-url.ts";

test("identifies the requested resource in web and API permalinks", () => {
  const project = resourceIdentifier("projects");
  expect(project("https://app.asana.com/1/11/project/22/list?view=1")).toBe(
    "22",
  );
  expect(project("https://app.asana.com/0/22/board")).toBe("22");
  expect(project("https://app.asana.com/api/1.0/projects/22")).toBe("22");
  for (const other of [
    "https://app.asana.com/0/22/33",
    "https://app.asana.com/1/11/project/22/task/33",
    "https://other.example/0/22",
    "https://app.asana.com/api/1.0/users/22",
  ]) {
    expect(project(other)).toBe(other);
  }
  expect(
    resourceIdentifier("attachments")(
      "https://app.asana.com/app/asana/-/get_asset?asset_id=33",
    ),
  ).toBe("33");
});

test.each([
  ["workspaces", "/1/11/home", "11"],
  ["projects", "/1/11/project/22/view/55", "22"],
  ["sections", "/api/1.0/sections/33", "33"],
  ["projects", "/1/11/project/22/list/33", "22"],
  ["stories", "/1/11/inbox/22/item/33/story/44", "44"],
  ["users", "/0/profile/44", "44"],
  ["stories", "/1/11/project/22/task/55/comment/66", "66"],
  ["custom_fields", "/api/1.0/custom_fields/77", "77"],
] as const)("extracts %s identifiers", (resource, path, gid) => {
  expect(resourceIdentifier(resource)("https://app.asana.com" + path)).toBe(
    gid,
  );
});
