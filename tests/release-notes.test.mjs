import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  normalizeReleaseNotes,
  releaseBody,
  releaseSubject,
  splitClauses,
} from "../scripts/releaseNotes.mjs";
import {
  NO_PUBLISH_TAG_MARKER,
  REQUIRED_RELEASE_PLATFORMS,
  assertManifestVersionMatchesTag,
  assertPromotionForward,
  assertPublishedAsLatest,
  assertReleaseWorkflowRunFound,
  buildReleaseDispatchArgs,
  buildReleaseTagMessage,
  classifyReleaseState,
  compareSemver,
  computeNextVersion,
  formatReleaseBody,
  isNoPublishTagMessage,
  parseLatestReleaseTagResponse,
  parseReleaseArgs,
  pollPublishedState,
  selectReleaseWorkflowRun,
  validateReleaseAssetSet,
} from "../scripts/release.mjs";

describe("release notes formatting", () => {
  it("splits a one-line summary into bullets", () => {
    const notes = normalizeReleaseNotes(
      "修复进度浮层被裁切的问题，修正模型单价档位误匹配，新增过程纪律提醒"
    );
    assert.equal(
      notes,
      ["- 修复进度浮层被裁切的问题", "- 修正模型单价档位误匹配", "- 新增过程纪律提醒"].join("\n")
    );
  });

  it("keeps commas nested inside brackets", () => {
    assert.deepEqual(splitClauses("新增提醒（默认连续 15 步，未输出正文），修复拖拽"), [
      "新增提醒（默认连续 15 步，未输出正文）",
      "修复拖拽",
    ]);
  });

  it("leaves a single clause untouched", () => {
    assert.equal(normalizeReleaseNotes("修复拖拽失效"), "修复拖拽失效");
  });

  it("decodes escaped newlines and bulletizes plain lines", () => {
    assert.equal(
      normalizeReleaseNotes("修复拖拽失效\\n修正模型单价"),
      ["- 修复拖拽失效", "- 修正模型单价"].join("\n")
    );
  });

  it("preserves authored Markdown lists and blank lines", () => {
    const input = ["修复拖拽失效", "", "- 修正模型单价", "- 新增过程纪律"].join("\n");
    assert.equal(normalizeReleaseNotes(input), input);
  });

  it("collapses runs of blank lines but keeps paragraph breaks", () => {
    const input = "## 修复\n\n\n\n第一段\n\n第二段";
    assert.equal(normalizeReleaseNotes(input), "## 修复\n\n第一段\n\n第二段");
  });

  it("derives commit subject and body from a multi-line summary", () => {
    const input = "修复拖拽失效\n\n- 修正模型单价\n- 新增过程纪律";
    assert.equal(releaseSubject(input), "修复拖拽失效");
    assert.equal(releaseBody(input), "- 修正模型单价\n- 新增过程纪律");
  });

  it("returns empty values for an empty summary", () => {
    assert.equal(normalizeReleaseNotes(""), "");
    assert.equal(releaseSubject(""), "");
    assert.equal(releaseBody(""), "");
  });
});

describe("release version guardrails", () => {
  it("computes patch, minor, major and explicit bumps", () => {
    assert.equal(computeNextVersion("0.4.9", "patch"), "0.4.10");
    assert.equal(computeNextVersion("0.4.9", "minor"), "0.5.0");
    assert.equal(computeNextVersion("0.4.9", "major"), "1.0.0");
    assert.equal(computeNextVersion("v0.4.9", "v0.5.0"), "0.5.0");
  });

  it("rejects explicit targets at or below the current version", () => {
    assert.throws(() => computeNextVersion("0.4.55", "0.4.55"), /must be greater/);
    assert.throws(() => computeNextVersion("0.4.55", "0.4.54"), /must be greater/);
    assert.throws(() => computeNextVersion("v0.4.55", "v0.4.9"), /must be greater/);
  });

  it("compares versions numerically instead of lexicographically", () => {
    assert.equal(compareSemver("v0.4.9", "0.4.10"), -1);
    assert.equal(compareSemver("0.4.10", "v0.4.9"), 1);
    assert.equal(compareSemver("1.0.0", "v1.0.0"), 0);
  });

  it("rejects promoting a tag older than the latest published release", () => {
    assert.equal(assertPromotionForward("v0.4.56", "v0.4.55"), "v0.4.56");
    assert.equal(assertPromotionForward("v0.4.55", "v0.4.55"), "v0.4.55");
    assert.equal(assertPromotionForward("v0.4.56", null), "v0.4.56");
    assert.throws(() => assertPromotionForward("v0.4.54", "v0.4.55"), /already the latest/);
    assert.throws(() => assertPromotionForward("v0.4.9", "v0.4.10"), /already the latest/);
  });
});

describe("GitHub actual Latest guardrails", () => {
  const wrap = (latestRelease) => JSON.stringify({ data: { repository: { latestRelease } } });

  it("reads the tag GitHub designates as latestRelease", () => {
    assert.equal(
      parseLatestReleaseTagResponse(
        wrap({ tagName: "v0.4.56", isDraft: false })
      ),
      "v0.4.56"
    );
  });

  it("returns null only when GitHub explicitly reports latestRelease: null", () => {
    assert.equal(parseLatestReleaseTagResponse(wrap(null)), null);
    // A missing field is not the same as one GitHub explicitly set to null.
    assert.throws(
      () =>
        parseLatestReleaseTagResponse(
          JSON.stringify({ data: { repository: {} } })
        ),
      /omitted latestRelease/
    );
  });

  it("fails closed on GraphQL errors instead of skipping ordering", () => {
    assert.throws(
      () => parseLatestReleaseTagResponse(JSON.stringify({ errors: [{ message: "API rate limit" }] })),
      /GraphQL error.*API rate limit/
    );
  });

  it("fails closed on invalid JSON or a missing repository", () => {
    assert.throws(() => parseLatestReleaseTagResponse("not-json"), /invalid JSON/);
    assert.throws(
      () => parseLatestReleaseTagResponse(JSON.stringify({ data: {} })),
      /missing data\.repository/
    );
  });

  it("fails closed on a draft or tagless latestRelease", () => {
    assert.throws(() => parseLatestReleaseTagResponse(wrap({ tagName: "v0.4.56", isDraft: true })), /Draft/);
    assert.throws(() => parseLatestReleaseTagResponse(wrap({ isDraft: false })), /no tagName/);
  });

  it("verifies the promoted release is published and is the actual Latest", () => {
    assert.equal(
      assertPublishedAsLatest({
        tag: "v0.4.56",
        release: { isDraft: false, tagName: "v0.4.56" },
        latestTag: "v0.4.56",
      }),
      "v0.4.56"
    );
    // A tag without the v prefix still compares numerically.
    assert.equal(
      assertPublishedAsLatest({
        tag: "v0.4.56",
        release: { isDraft: false, tagName: "v0.4.56" },
        latestTag: "0.4.56",
      }),
      "v0.4.56"
    );
  });

  it("fails when the promoted release is still Draft or is not actual Latest", () => {
    assert.throws(
      () =>
        assertPublishedAsLatest({
          tag: "v0.4.56",
          release: { isDraft: true, tagName: "v0.4.56" },
          latestTag: "v0.4.56",
        }),
      /still a Draft/
    );
    assert.throws(
      () =>
        assertPublishedAsLatest({
          tag: "v0.4.56",
          release: { isDraft: false, tagName: "v0.4.56" },
          latestTag: "v0.4.55",
        }),
      /actual Latest/
    );
    assert.throws(
      () =>
        assertPublishedAsLatest({
          tag: "v0.4.56",
          release: { isDraft: false, tagName: "v0.4.56" },
          latestTag: null,
        }),
      /did not report a latest release/
    );
    assert.throws(
      () =>
        assertPublishedAsLatest({
          tag: "v0.4.56",
          release: { isDraft: false, tagName: "v0.4.55" },
          latestTag: "v0.4.56",
        }),
      /unexpected tag/
    );
    assert.throws(
      () =>
        assertPublishedAsLatest({
          tag: "v0.4.56",
          release: { isDraft: false },
          latestTag: "v0.4.56",
        }),
      /did not report a tagName/
    );
  });

  it("retries transient post-promotion state with bounded polling", () => {
    let reads = 0;
    const waits = [];
    const result = pollPublishedState({
      tag: "v0.4.56",
      attempts: 4,
      delayMs: 5,
      wait: (ms) => waits.push(ms),
      read: () => {
        reads += 1;
        if (reads < 3) {
          return { release: { isDraft: true, tagName: "v0.4.56" }, latestTag: "v0.4.55" };
        }
        return { release: { isDraft: false, tagName: "v0.4.56" }, latestTag: "v0.4.56" };
      },
    });
    assert.equal(result, "v0.4.56");
    assert.equal(reads, 3);
    assert.deepEqual(waits, [5, 5]);
  });

  it("fails closed after the bounded polling budget", () => {
    let reads = 0;
    assert.throws(
      () =>
        pollPublishedState({
          tag: "v0.4.56",
          attempts: 3,
          delayMs: 0,
          wait: () => {},
          read: () => {
            reads += 1;
            throw new Error("temporary API failure");
          },
        }),
      /temporary API failure/
    );
    assert.equal(reads, 3);
  });
});

describe("release workflow coordination", () => {
  it("marks --no-publish tags so the tag-push fallback cannot publish", () => {
    const marked = buildReleaseTagMessage({
      tag: "v0.4.56",
      notes: "修复拖拽失效",
      noPublish: true,
    });
    assert.ok(marked.startsWith("修复拖拽失效"));
    assert.ok(marked.includes(NO_PUBLISH_TAG_MARKER));
    assert.equal(isNoPublishTagMessage(marked), true);

    const normal = buildReleaseTagMessage({ tag: "v0.4.56", notes: "修复拖拽失效" });
    assert.equal(normal, "修复拖拽失效");
    assert.equal(isNoPublishTagMessage(normal), false);
  });

  it("passes the publish intent to workflow_dispatch", () => {
    assert.deepEqual(buildReleaseDispatchArgs("main", "v0.4.56", { publish: true }), [
      "workflow",
      "run",
      "release.yml",
      "--ref",
      "main",
      "-f",
      "tag=v0.4.56",
      "-f",
      "publish=true",
    ]);
    assert.ok(
      buildReleaseDispatchArgs("main", "v0.4.56", { publish: false }).includes("publish=false")
    );
  });

  it("fails wait mode when the workflow run cannot be located", () => {
    assert.throws(() => assertReleaseWorkflowRunFound(null, "v0.4.56"), /no release\.yml workflow run/);
    const run = { databaseId: 42, url: "https://example.invalid/run/42" };
    assert.equal(assertReleaseWorkflowRunFound(run, "v0.4.56").databaseId, 42);
  });

  it("parses --verify-assets, --verify-published and --no-publish flags", () => {
    const opts = parseReleaseArgs(
      ["--verify-assets", "v0.4.56", "--verify-published", "v0.4.57", "--no-publish"]
    );
    assert.equal(opts.verifyTag, "v0.4.56");
    assert.equal(opts.verifyPublishedTag, "v0.4.57");
    assert.equal(opts.noPublish, true);
  });

  it("keeps the release workflow gated on publish intent and asset checks", () => {
    const workflow = fs.readFileSync(
      new URL("../.github/workflows/release.yml", import.meta.url),
      "utf8"
    );
    // Dedicated input so a dispatched run honors --no-publish.
    assert.match(workflow, /workflow_dispatch:[\s\S]*?publish:[\s\S]*?default:\s*true/);
    // The tag-push fallback reads the annotated-tag marker.
    assert.match(workflow, /pragent-release:publish=false/);
    // Guard exposes both run and publish intent.
    assert.match(workflow, /outputs:[\s\S]*?publish:\s*\$\{\{ steps\.guard\.outputs\.publish \}\}/);
    // Promotion job requires publish=true and re-verifies assets in CI.
    assert.match(workflow, /needs\.verify-signing-key\.outputs\.publish == 'true'/);
    assert.match(workflow, /--verify-assets/);
  });

  it("verifies the tagged source through reusable CI before building and promoting", () => {
    const workflow = fs.readFileSync(
      new URL("../.github/workflows/release.yml", import.meta.url),
      "utf8"
    );
    assert.match(workflow, /uses:\s*\.\/\.github\/workflows\/ci\.yml/);
    assert.match(
      workflow,
      /publish-tauri:[\s\S]*?needs:\s*\[verify-signing-key, verify-source, decide-build\]/
    );
    assert.match(
      workflow,
      /publish-release:[\s\S]*?needs:\s*\[verify-signing-key, verify-source, decide-build, publish-tauri\]/
    );
    // Verify the target tag source for both dispatch and tag entries.
    assert.match(workflow, /format\('refs\/tags\/\{0\}', inputs\.tag\)/);
    // Promotion must be followed by an explicit actual-Latest check.
    const promoteAt = workflow.indexOf("gh release edit");
    const verifyAt = workflow.indexOf("--verify-published");
    assert.ok(promoteAt >= 0, "release workflow should promote with gh release edit");
    assert.ok(verifyAt > promoteAt, "release workflow must verify actual Latest after promotion");
  });

  it("serializes release runs and skips duplicate rebuilds only when assets are complete", () => {
    const workflow = fs.readFileSync(
      new URL("../.github/workflows/release.yml", import.meta.url),
      "utf8"
    );
    assert.match(
      workflow,
      /concurrency:\s*\n\s*group:\s*release-pipeline\s*\n\s*cancel-in-progress:\s*false/
    );
    assert.match(workflow, /max-parallel:\s*1/);
    assert.match(workflow, /--release-state/);
    assert.match(workflow, /needs\.decide-build\.outputs\.build != 'true' \|\| needs\.publish-tauri\.result == 'success'/);
  });

  it("honors the tag no-publish marker for dispatch and ignores startup_failure", () => {
    const workflow = fs.readFileSync(
      new URL("../.github/workflows/release.yml", import.meta.url),
      "utf8"
    );
    assert.match(workflow, /TAG_INPUT:/);
    assert.match(
      workflow,
      /if \[ "\$EVENT_NAME" = "push" \] \|\| \[ -n "\$TAG_INPUT" \] \|\| \[\[ "\$RELEASE_REF" == refs\/tags\/\* \]\]; then/,
      "pushes, explicit tag inputs and manual dispatches from a tag ref must read the tag annotation"
    );
    assert.match(workflow, /startup_failure/);
    assert.match(workflow, /--verify-tag-source/);
    assert.match(workflow, /--format-release-notes/);
    assert.doesNotMatch(workflow, /cat -s/);
  });
});

describe("workflow run selection", () => {
  const tag = "v0.4.56";
  const now = Date.now();
  const makeRun = (overrides) => ({
    databaseId: 1,
    event: "push",
    headBranch: tag,
    displayTitle: `Release ${tag}`,
    createdAt: new Date(now).toISOString(),
    status: "in_progress",
    conclusion: null,
    url: "https://example.invalid/run/1",
    ...overrides,
  });

  it("prefers a matching dispatched run even when the dispatch call reported an error", () => {
    const dispatch = makeRun({ databaseId: 2, event: "workflow_dispatch", headBranch: "main" });
    const push = makeRun({ databaseId: 1 });
    assert.equal(selectReleaseWorkflowRun([push, dispatch], { tag, sinceMs: now - 1000 }), dispatch);
  });

  it("never selects a skipped push run", () => {
    const skipped = makeRun({ status: "completed", conclusion: "skipped" });
    assert.equal(selectReleaseWorkflowRun([skipped], { tag, sinceMs: now - 1000 }), null);
  });

  it("ignores a startup_failure dispatch when a usable push run exists", () => {
    const failedDispatch = makeRun({
      databaseId: 2,
      event: "workflow_dispatch",
      headBranch: "main",
      status: "completed",
      conclusion: "startup_failure",
    });
    const push = makeRun({ databaseId: 1 });
    assert.equal(
      selectReleaseWorkflowRun([failedDispatch, push], { tag, sinceMs: now - 1000 }),
      push
    );
  });

  it("surfaces a failed dispatch when no usable run exists", () => {
    const failedDispatch = makeRun({
      databaseId: 2,
      event: "workflow_dispatch",
      headBranch: "main",
      status: "completed",
      conclusion: "startup_failure",
    });
    assert.equal(
      selectReleaseWorkflowRun([failedDispatch], { tag, sinceMs: now - 1000 }),
      failedDispatch
    );
  });

  it("waits for a dispatch before trusting a queued push run", () => {
    const push = makeRun({ databaseId: 1, status: "queued" });
    assert.equal(
      selectReleaseWorkflowRun([push], { tag, sinceMs: now - 1000, includePush: false }),
      null
    );
    assert.equal(
      selectReleaseWorkflowRun([push], { tag, sinceMs: now - 1000, includePush: true }),
      push
    );
  });
});

describe("release state classification", () => {
  const tag = "v0.4.56";
  const baseUrl = "https://github.com/ashu1800/PRAgent/releases/download/v0.4.56";
  const assets = [
    "latest.json",
    "PRAgent_0.4.56_x64-setup.exe",
    "PRAgent_0.4.56_aarch64.app.tar.gz",
    "PRAgent_0.4.56_x64.app.tar.gz",
    "PRAgent_0.4.56_amd64.AppImage",
  ];
  const manifest = () => ({
    version: "0.4.56",
    platforms: {
      "windows-x86_64": { signature: "s", url: `${baseUrl}/PRAgent_0.4.56_x64-setup.exe` },
      "darwin-aarch64": { signature: "s", url: `${baseUrl}/PRAgent_0.4.56_aarch64.app.tar.gz` },
      "darwin-x86_64": { signature: "s", url: `${baseUrl}/PRAgent_0.4.56_x64.app.tar.gz` },
      "linux-x86_64": { signature: "s", url: `${baseUrl}/PRAgent_0.4.56_amd64.AppImage` },
    },
  });

  it("reports missing when no release exists", () => {
    assert.equal(classifyReleaseState({ tag, releaseExists: false }), "missing");
  });

  it("reports complete only for a valid four-platform asset set", () => {
    assert.equal(
      classifyReleaseState({ tag, releaseExists: true, assetNames: assets, updaterManifest: manifest() }),
      "complete"
    );
  });

  it("reports incomplete for missing assets or manifest", () => {
    assert.equal(
      classifyReleaseState({
        tag,
        releaseExists: true,
        assetNames: assets.filter((name) => name !== "latest.json"),
        updaterManifest: manifest(),
      }),
      "incomplete"
    );
    assert.equal(
      classifyReleaseState({
        tag,
        releaseExists: true,
        assetNames: assets,
        updaterManifest: null,
      }),
      "incomplete"
    );
  });
});

describe("release body formatting", () => {
  it("strips the no-publish marker and trailing whitespace", () => {
    const body = formatReleaseBody({
      tag: "v0.4.56",
      tagContents: "修复拖拽失效   \n\n<!-- pragent-release:publish=false -->",
    });
    assert.equal(body, "修复拖拽失效");
  });

  it("falls back to the commit body for the default tag message", () => {
    const body = formatReleaseBody({
      tag: "v0.4.56",
      tagContents: "Release v0.4.56",
      commitBody: "Release v0.4.56: 修复拖拽失效\n\n- 修正模型单价\n- 新增过程纪律",
    });
    assert.equal(body, "修复拖拽失效\n\n- 修正模型单价\n- 新增过程纪律");
  });

  it("normalizes CRLF and collapses blank runs", () => {
    const body = formatReleaseBody({
      tag: "v0.4.56",
      tagContents: "修复拖拽失效\r\n\r\n\r\n第二段\r\n",
    });
    assert.equal(body, "修复拖拽失效\n\n第二段");
  });

  it("uses the localized default when both sources are empty", () => {
    assert.equal(formatReleaseBody({ tag: "v0.4.56", tagContents: "", commitBody: "" }), "PRAgent v0.4.56 更新");
  });
});

describe("manifest provenance", () => {
  it("accepts manifests matching the tag", () => {
    assert.equal(
      assertManifestVersionMatchesTag({
        tag: "v0.4.56",
        pkgVersion: "0.4.56",
        cargoVersion: "0.4.56",
        tauriVersion: "0.4.56",
      }),
      "v0.4.56"
    );
  });

  it("rejects a manifest version mismatch or a missing file version", () => {
    assert.throws(
      () =>
        assertManifestVersionMatchesTag({
          tag: "v0.4.56",
          pkgVersion: "0.4.55",
          cargoVersion: "0.4.56",
          tauriVersion: "0.4.56",
        }),
      /package\.json declares 0\.4\.55/
    );
    assert.throws(
      () =>
        assertManifestVersionMatchesTag({
          tag: "v0.4.56",
          pkgVersion: "0.4.56",
          cargoVersion: undefined,
          tauriVersion: "0.4.56",
        }),
      /Cargo\.toml declares \(missing\)/
    );
  });
});

describe("CI workflow guardrails", () => {
  const ci = fs.readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

  it("no longer skips release commits based on the commit title", () => {
    assert.doesNotMatch(ci, /head_commit\.message/);
    assert.doesNotMatch(ci, /startsWith\(github\.event\.head_commit\.message, 'Release v'\)/);
  });

  it("is reusable and checks out the requested release ref", () => {
    assert.match(ci, /workflow_call:/);
    assert.match(ci, /ref:\s*\$\{\{ inputs\.ref \}\}/);
  });

  it("uses read-only repository permissions", () => {
    assert.match(ci, /permissions:\s*\n\s*contents:\s*read/);
  });

  it("includes browser E2E in the verification suite", () => {
    assert.match(ci, /pnpm exec playwright install --with-deps chromium/);
    assert.match(ci, /pnpm test:e2e/);
  });
});

describe("release asset verification", () => {
  const tag = "v0.4.56";
  const assetNames = [
    "latest.json",
    "PRAgent_0.4.56_x64-setup.exe",
    "PRAgent_0.4.56_aarch64.app.tar.gz",
    "PRAgent_0.4.56_x64.app.tar.gz",
    "PRAgent_0.4.56_amd64.AppImage",
  ];
  const baseUrl = "https://github.com/ashu1800/PRAgent/releases/download/v0.4.56";
  const manifest = () => ({
    version: "0.4.56",
    platforms: {
      "windows-x86_64": {
        signature: "win-signature",
        url: `${baseUrl}/PRAgent_0.4.56_x64-setup.exe`,
      },
      "darwin-aarch64": {
        signature: "arm-signature",
        url: `${baseUrl}/PRAgent_0.4.56_aarch64.app.tar.gz`,
      },
      "darwin-x86_64": {
        signature: "mac-signature",
        url: `${baseUrl}/PRAgent_0.4.56_x64.app.tar.gz`,
      },
      "linux-x86_64": {
        signature: "linux-signature",
        url: `${baseUrl}/PRAgent_0.4.56_amd64.AppImage`,
      },
    },
  });

  it("accepts latest.json plus all four platform/arch assets", () => {
    const result = validateReleaseAssetSet({
      tag,
      assetNames,
      updaterManifest: manifest(),
    });
    assert.equal(result.version, "0.4.56");
    assert.deepEqual(result.platforms, [...REQUIRED_RELEASE_PLATFORMS]);
    assert.equal(result.assets.length, 4);
  });

  it("accepts the artifact naming produced by tauri-action", () => {
    const realNames = [
      "latest.json",
      "PRAgent_0.4.56_x64_en-US.msi",
      "PRAgent_aarch64.app.tar.gz",
      "PRAgent_x64.app.tar.gz",
      "PRAgent_0.4.56_amd64.AppImage",
    ];
    const realManifest = {
      version: "0.4.56",
      platforms: {
        "windows-x86_64": {
          signature: "signature",
          url: `${baseUrl}/PRAgent_0.4.56_x64_en-US.msi`,
        },
        "darwin-aarch64": {
          signature: "signature",
          url: `${baseUrl}/PRAgent_aarch64.app.tar.gz`,
        },
        "darwin-x86_64": {
          signature: "signature",
          url: `${baseUrl}/PRAgent_x64.app.tar.gz`,
        },
        "linux-x86_64": {
          signature: "signature",
          url: `${baseUrl}/PRAgent_0.4.56_amd64.AppImage`,
        },
      },
    };
    const result = validateReleaseAssetSet({
      tag,
      assetNames: realNames,
      updaterManifest: realManifest,
    });
    assert.equal(result.assets.length, 4);
  });

  it("ignores additional installers and signature assets", () => {
    const withExtras = [
      ...assetNames,
      "PRAgent_0.4.56_x64-setup.exe.sig",
      "PRAgent_0.4.56_x64_en-US.msi",
      "PRAgent_0.4.56_aarch64.dmg",
      "PRAgent_0.4.56_x64.dmg",
      "PRAgent_0.4.56_amd64.deb",
    ];
    const result = validateReleaseAssetSet({
      tag,
      assetNames: withExtras,
      updaterManifest: manifest(),
    });
    assert.equal(result.assets.length, 4);
  });

  it("rejects an empty release", () => {
    assert.throws(
      () => validateReleaseAssetSet({ tag, assetNames: [], updaterManifest: manifest() }),
      /no uploaded assets/
    );
  });

  it("rejects a release without latest.json", () => {
    assert.throws(
      () =>
        validateReleaseAssetSet({
          tag,
          assetNames: assetNames.filter((name) => name !== "latest.json"),
          updaterManifest: manifest(),
        }),
      /missing updater manifest latest\.json/
    );
  });

  it("rejects a manifest whose version does not match the tag", () => {
    const mismatched = { ...manifest(), version: "0.4.55" };
    assert.throws(
      () => validateReleaseAssetSet({ tag, assetNames, updaterManifest: mismatched }),
      /declares version "0\.4\.55"/
    );
  });

  it("rejects a manifest missing a platform/arch entry", () => {
    const partial = manifest();
    delete partial.platforms["linux-x86_64"];
    assert.throws(
      () => validateReleaseAssetSet({ tag, assetNames, updaterManifest: partial }),
      /missing platform entries: linux-x86_64/
    );
  });

  it("rejects a platform entry whose referenced asset was not uploaded", () => {
    assert.throws(
      () =>
        validateReleaseAssetSet({
          tag,
          assetNames: assetNames.filter((name) => name !== "PRAgent_0.4.56_amd64.AppImage"),
          updaterManifest: manifest(),
        }),
      /referenced asset "PRAgent_0\.4\.56_amd64\.AppImage" is not uploaded/
    );
  });

  it("rejects platform entries that point at the same asset", () => {
    const duplicated = manifest();
    duplicated.platforms["darwin-x86_64"].url = `${baseUrl}/PRAgent_0.4.56_aarch64.app.tar.gz`;
    assert.throws(
      () => validateReleaseAssetSet({ tag, assetNames, updaterManifest: duplicated }),
      /reuses asset "PRAgent_0\.4\.56_aarch64\.app\.tar\.gz" already used by darwin-aarch64/
    );
  });

  it("rejects a platform entry with a missing signature or wrong artifact type", () => {
    const unsigned = manifest();
    unsigned.platforms["windows-x86_64"].signature = "";
    assert.throws(
      () => validateReleaseAssetSet({ tag, assetNames, updaterManifest: unsigned }),
      /windows-x86_64: missing signature/
    );

    const wrongType = manifest();
    wrongType.platforms["windows-x86_64"].url = `${baseUrl}/PRAgent_0.4.56_amd64.AppImage`;
    assert.throws(
      () => validateReleaseAssetSet({ tag, assetNames, updaterManifest: wrongType }),
      /windows-x86_64: asset .* is not a Windows x64/
    );
  });
});
