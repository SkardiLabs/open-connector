import { describe, expect, it, vi } from "vitest";
import { serializeRuntimeActionResult } from "../../../server/api/runtime-api.ts";
import { provider as larkProvider } from "../../lark/definition.ts";
import { toProviderExecutionError } from "../../provider-runtime.ts";
import { feishuActions, feishuOAuthScopesFor } from "../actions.ts";
import { provider as feishuProvider } from "../definition.ts";
import { createFeishuJsonRequest } from "./client.ts";
import { feishuMeetingArtifactScopes } from "./minutes-actions.ts";
import { createFeishuMinutesActionHandlers } from "./minutes-runtime.ts";

const openBaseUrl = "https://open.feishu.cn/open-apis";

// Constructed provider-wire shapes, not live-account captures.
function handlers(fetcher: typeof fetch) {
  return createFeishuMinutesActionHandlers(
    createFeishuJsonRequest({ openBaseUrl, accessToken: "fixture-only", fetcher }),
  );
}

function requestOf(call: Parameters<typeof fetch>): Request {
  return call[0] instanceof Request ? call[0] : new Request(call[0], call[1]);
}

describe("Feishu video meeting records", () => {
  // Feishu's response body is `{ meeting, related_artifacts }`: the artifacts
  // are a sibling of the meeting, and each query_mode answers one of the two
  // (the official SDK names them GetOnlyMeeting and GetOnlyRelatedArtifacts).
  it("reads the meeting and its related artifacts in two requests when includeArtifacts is set", async () => {
    const fetcher = vi.fn<typeof fetch>(async (...call) => {
      const mode = new URL(requestOf(call).url).searchParams.get("query_mode");
      return Response.json({
        code: 0,
        msg: "success",
        data:
          mode === "1"
            ? { related_artifacts: { note_doc_token: "doxcn_note", verbatim_doc_token: "doxcn_verbatim" } }
            : { meeting: { id: "6911188411934433028", start_time: "1608883322", note_id: "note_1" } },
      });
    });

    await expect(
      handlers(fetcher).get_vc_meeting({
        meetingId: "6911188411934433028",
        includeParticipants: true,
        includeArtifacts: true,
      }),
    ).resolves.toEqual({
      meeting: { id: "6911188411934433028", start_time: "1608883322", note_id: "note_1" },
      relatedArtifacts: { note_doc_token: "doxcn_note", verbatim_doc_token: "doxcn_verbatim" },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [meetingUrl, artifactsUrl] = fetcher.mock.calls.map((call) => new URL(requestOf(call).url));
    expect(meetingUrl!.pathname).toBe("/open-apis/vc/v1/meetings/6911188411934433028");
    expect(meetingUrl!.searchParams.get("query_mode")).toBe("0");
    expect(meetingUrl!.searchParams.get("with_participants")).toBe("true");
    expect(artifactsUrl!.pathname).toBe("/open-apis/vc/v1/meetings/6911188411934433028");
    expect(artifactsUrl!.searchParams.get("query_mode")).toBe("1");
    expect(artifactsUrl!.searchParams.get("with_participants")).toBe("false");
  });

  it("returns empty related artifacts when Feishu sends none", async () => {
    const fetcher = vi.fn<typeof fetch>(async (...call) => {
      const mode = new URL(requestOf(call).url).searchParams.get("query_mode");
      return Response.json({
        code: 0,
        msg: "success",
        data: mode === "1" ? {} : { meeting: { id: "6911188411934433028" } },
      });
    });

    await expect(
      handlers(fetcher).get_vc_meeting({ meetingId: "6911188411934433028", includeArtifacts: true }),
    ).resolves.toEqual({ meeting: { id: "6911188411934433028" }, relatedArtifacts: {} });
  });

  it("makes one meeting request and returns no artifacts when includeArtifacts is omitted", async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({ code: 0, msg: "success", data: { meeting: { id: "6911188411934433028" } } }),
    );

    await expect(handlers(fetcher).get_vc_meeting({ meetingId: "6911188411934433028" })).resolves.toEqual({
      meeting: { id: "6911188411934433028" },
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    const url = new URL(requestOf(fetcher.mock.calls[0]!).url);
    expect(url.searchParams.get("query_mode")).toBe("0");
    expect(url.searchParams.get("with_participants")).toBe("false");
  });

  it("searches meetings in a start-time window and answers a null page token on the last page", async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({
        code: 0,
        msg: "success",
        data: { items: [{ id: "6911188411934433028", display_info: "Weekly sync" }], has_more: false, page_token: "" },
      }),
    );

    await expect(
      handlers(fetcher).search_vc_meetings({
        startTime: "2026-11-01T00:00:00Z",
        endTime: "2026-11-08T00:00:00Z",
        pageSize: 30,
        pageToken: "page_2",
      }),
    ).resolves.toEqual({
      items: [{ id: "6911188411934433028", display_info: "Weekly sync" }],
      hasMore: false,
      pageToken: null,
    });
    const request = requestOf(fetcher.mock.calls[0]!);
    const url = new URL(request.url);
    expect(url.pathname).toBe("/open-apis/vc/v1/meetings/search");
    expect(Object.fromEntries(url.searchParams)).toEqual({ page_size: "30", page_token: "page_2" });
    expect(await request.json()).toEqual({
      meeting_filter: { start_time: { start_time: "2026-11-01T00:00:00Z", end_time: "2026-11-08T00:00:00Z" } },
    });
  });

  it("answers a null page token when Feishu's last page still carries one", async () => {
    // A real tenant's search answered the token it was sent, and the caller's walk stopped on the
    // repeat. Feishu sets `has_more: false` on a last page and may leave a token beside it, so the
    // token alone does not say there is another page.
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({ code: 0, msg: "success", data: { items: [], has_more: false, page_token: "page_2" } }),
    );

    await expect(
      handlers(fetcher).search_vc_meetings({
        startTime: "2026-11-01T00:00:00Z",
        endTime: "2026-11-08T00:00:00Z",
        pageToken: "page_2",
      }),
    ).resolves.toEqual({ items: [], hasMore: false, pageToken: null });
  });

  it("passes the page token on while Feishu says there is more", async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({
        code: 0,
        msg: "success",
        data: { items: [{ id: "6911188411934433028" }], has_more: true, page_token: "page_2" },
      }),
    );

    await expect(
      handlers(fetcher).search_vc_meetings({ startTime: "2026-11-01T00:00:00Z", endTime: "2026-11-08T00:00:00Z" }),
    ).resolves.toEqual({ items: [{ id: "6911188411934433028" }], hasMore: true, pageToken: "page_2" });
  });
});

describe("Feishu video meeting artifacts through the meeting note", () => {
  const meetingId = "6911188411934433028";
  const noteArtifacts = [
    { artifact_type: 1, doc_token: "doxcn_note_from_note" },
    { artifact_type: 2, doc_token: "doxcn_verbatim_from_note" },
  ];

  interface MeetingFixture {
    readonly meeting?: Record<string, unknown>;
    readonly relatedArtifacts?: Record<string, unknown>;
    readonly meetingAnswer?: () => Response;
    readonly artifactsAnswer?: () => Response;
    readonly note?: () => Response;
  }

  // Routes each request the way Feishu would: query_mode 0 is the meeting, query_mode 1 its
  // related artifacts, and /vc/v1/notes/:note_id the note.
  function meetingFetcher(fixture: MeetingFixture) {
    return vi.fn<typeof fetch>(async (...call) => {
      const url = new URL(requestOf(call).url);
      if (url.pathname.includes("/vc/v1/notes/")) {
        return fixture.note!();
      }
      if (url.searchParams.get("query_mode") === "1") {
        return (
          fixture.artifactsAnswer?.() ??
          Response.json({ code: 0, msg: "success", data: { related_artifacts: fixture.relatedArtifacts ?? {} } })
        );
      }
      return (
        fixture.meetingAnswer?.() ??
        Response.json({
          code: 0,
          msg: "success",
          data: { meeting: fixture.meeting ?? { id: meetingId, note_id: "note_1" } },
        })
      );
    });
  }

  function refusal(status: number, code: number): () => Response {
    return () => Response.json({ code, msg: "no permission" }, { status });
  }

  function noteAnswer(artifacts: readonly Record<string, unknown>[] = noteArtifacts): () => Response {
    return () => Response.json({ code: 0, msg: "success", data: { note: { artifacts } } });
  }

  function notePaths(fetcher: ReturnType<typeof meetingFetcher>): string[] {
    return fetcher.mock.calls
      .map((call) => new URL(requestOf(call).url).pathname)
      .filter((path) => path.includes("/vc/v1/notes/"));
  }

  it("fills both tokens from one note read when Feishu withholds both keys", async () => {
    const fetcher = meetingFetcher({ note: noteAnswer() });

    await expect(handlers(fetcher).get_vc_meeting({ meetingId, includeArtifacts: true })).resolves.toEqual({
      meeting: { id: meetingId, note_id: "note_1" },
      relatedArtifacts: { note_doc_token: "doxcn_note_from_note", verbatim_doc_token: "doxcn_verbatim_from_note" },
    });
    expect(notePaths(fetcher)).toEqual(["/open-apis/vc/v1/notes/note_1"]);
  });

  it("fills only the withheld key and keeps an empty string Feishu sent", async () => {
    const fetcher = meetingFetcher({ relatedArtifacts: { note_doc_token: "" }, note: noteAnswer() });

    await expect(handlers(fetcher).get_vc_meeting({ meetingId, includeArtifacts: true })).resolves.toMatchObject({
      relatedArtifacts: { note_doc_token: "", verbatim_doc_token: "doxcn_verbatim_from_note" },
    });
  });

  it("does not read the note when Feishu answered both keys", async () => {
    const fetcher = meetingFetcher({ relatedArtifacts: { note_doc_token: "doxcn_note", verbatim_doc_token: "" } });

    await expect(handlers(fetcher).get_vc_meeting({ meetingId, includeArtifacts: true })).resolves.toMatchObject({
      relatedArtifacts: { note_doc_token: "doxcn_note", verbatim_doc_token: "" },
    });
    expect(notePaths(fetcher)).toEqual([]);
  });

  it("does not read a note when the meeting has no note_id", async () => {
    const fetcher = meetingFetcher({ meeting: { id: meetingId } });

    await expect(handlers(fetcher).get_vc_meeting({ meetingId, includeArtifacts: true })).resolves.toEqual({
      meeting: { id: meetingId },
      relatedArtifacts: {},
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    [403, 121005],
    [404, 121004],
    [400, 121002],
    [400, 99991679],
  ])("leaves the keys absent when the note read answers HTTP %i code %i", async (status, code) => {
    const fetcher = meetingFetcher({
      note: () => Response.json({ code, msg: "fixture refusal" }, { status }),
    });

    await expect(handlers(fetcher).get_vc_meeting({ meetingId, includeArtifacts: true })).resolves.toEqual({
      meeting: { id: meetingId, note_id: "note_1" },
      relatedArtifacts: {},
    });
    expect(notePaths(fetcher)).toHaveLength(1);
  });

  it("fails when the note read fails for any other reason", async () => {
    const fetcher = meetingFetcher({
      note: () => Response.json({ code: 121001, msg: "internal error" }, { status: 500 }),
    });

    await expect(handlers(fetcher).get_vc_meeting({ meetingId, includeArtifacts: true })).rejects.toMatchObject({
      status: 500,
    });
  });

  it("fills both tokens from the note when Feishu refuses the related artifacts after the meeting", async () => {
    const fetcher = meetingFetcher({ artifactsAnswer: refusal(403, 121005), note: noteAnswer() });

    await expect(handlers(fetcher).get_vc_meeting({ meetingId, includeArtifacts: true })).resolves.toEqual({
      meeting: { id: meetingId, note_id: "note_1" },
      relatedArtifacts: { note_doc_token: "doxcn_note_from_note", verbatim_doc_token: "doxcn_verbatim_from_note" },
    });
    expect(notePaths(fetcher)).toEqual(["/open-apis/vc/v1/notes/note_1"]);
  });

  it.each([
    [404, 121004],
    [400, 121002],
    [400, 99991679],
  ])("answers no related artifacts when that request answers HTTP %i code %i", async (status, code) => {
    const fetcher = meetingFetcher({ meeting: { id: meetingId }, artifactsAnswer: refusal(status, code) });

    await expect(handlers(fetcher).get_vc_meeting({ meetingId, includeArtifacts: true })).resolves.toEqual({
      meeting: { id: meetingId },
      relatedArtifacts: {},
    });
  });

  it("answers no related artifacts when that request is refused and the meeting has no note", async () => {
    const fetcher = meetingFetcher({ meeting: { id: meetingId }, artifactsAnswer: refusal(403, 121005) });

    await expect(handlers(fetcher).get_vc_meeting({ meetingId, includeArtifacts: true })).resolves.toEqual({
      meeting: { id: meetingId },
      relatedArtifacts: {},
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("fails when the related artifacts request fails for any other reason", async () => {
    const fetcher = meetingFetcher({
      artifactsAnswer: () => Response.json({ code: 121001, msg: "internal error" }, { status: 500 }),
      note: noteAnswer(),
    });

    await expect(handlers(fetcher).get_vc_meeting({ meetingId, includeArtifacts: true })).rejects.toMatchObject({
      status: 500,
    });
    expect(notePaths(fetcher)).toEqual([]);
  });

  it("still fails when Feishu refuses the meeting itself, with the code the gateway reports", async () => {
    const fetcher = meetingFetcher({ meetingAnswer: refusal(403, 121005) });

    const error = await handlers(fetcher)
      .get_vc_meeting({ meetingId, includeArtifacts: true })
      .catch((caught: unknown) => caught);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(
      serializeRuntimeActionResult({
        actionId: "feishu.get_vc_meeting",
        executionId: "fixture-execution",
        auditPersisted: false,
        result: toProviderExecutionError(error, "fixture request failed"),
      }),
    ).toMatchObject({
      status: 500,
      body: {
        success: false,
        errorCode: "provider_error",
        message: "Feishu 121005: no permission",
        data: { status: 403, details: { providerStatus: 403, providerCode: 121005 } },
      },
    });
  });

  it("fills nothing from an artifact with an empty doc_token", async () => {
    const fetcher = meetingFetcher({
      note: noteAnswer([
        { artifact_type: 1, doc_token: "" },
        { artifact_type: 2, doc_token: "doxcn_verbatim_from_note" },
      ]),
    });

    await expect(handlers(fetcher).get_vc_meeting({ meetingId, includeArtifacts: true })).resolves.toEqual({
      meeting: { id: meetingId, note_id: "note_1" },
      relatedArtifacts: { verbatim_doc_token: "doxcn_verbatim_from_note" },
    });
  });

  it("reads Lark's note on the Lark host through the same shared code", async () => {
    const fetcher = meetingFetcher({ note: noteAnswer() });
    const lark = createFeishuMinutesActionHandlers(
      createFeishuJsonRequest({
        openBaseUrl: "https://open.larksuite.com/open-apis",
        accessToken: "fixture-only",
        fetcher,
      }),
    );

    await expect(lark.get_vc_meeting({ meetingId, includeArtifacts: true })).resolves.toMatchObject({
      relatedArtifacts: { note_doc_token: "doxcn_note_from_note", verbatim_doc_token: "doxcn_verbatim_from_note" },
    });
    const noteUrl = fetcher.mock.calls
      .map((call) => new URL(requestOf(call).url))
      .find((url) => url.pathname.includes("/vc/v1/notes/"))!;
    expect(noteUrl.origin + noteUrl.pathname).toBe("https://open.larksuite.com/open-apis/vc/v1/notes/note_1");
  });

  it("keeps vc:note:read in the default consent while get_vc_meeting requires only the meeting read", () => {
    const action = feishuActions.find((candidate) => candidate.name === "get_vc_meeting")!;

    expect(action.requiredScopes).toEqual(["vc:meeting.meetingevent:read"]);
    for (const provider of [feishuProvider, larkProvider]) {
      const oauth = provider.auth.find((auth) => auth.type === "oauth2")!;
      expect(oauth.scopes).toContain("vc:note:read");
    }
  });
});

describe("Feishu video meeting artifact permissions", () => {
  it("keeps the artifact field permissions out of the default consent", () => {
    const action = feishuActions.find((candidate) => candidate.name === "get_vc_meeting")!;

    expect(action.requiredScopes).toEqual(["vc:meeting.meetingevent:read"]);
    expect(action.providerPermissions).toEqual(["vc:meeting.meetingevent:read"]);
    expect(feishuMeetingArtifactScopes).toEqual(["vc:meeting.artifact.note:read", "vc:meeting.artifact.verbatim:read"]);
    for (const scope of feishuMeetingArtifactScopes) {
      expect(feishuOAuthScopesFor(feishuActions)).not.toContain(scope);
    }
  });

  it("declares them optional on Feishu and Lark, so a caller can request them by name", () => {
    for (const provider of [feishuProvider, larkProvider]) {
      const oauth = provider.auth.find((auth) => auth.type === "oauth2")!;
      expect(oauth.optionalScopes).toEqual(feishuMeetingArtifactScopes);
      for (const scope of feishuMeetingArtifactScopes) {
        expect(oauth.scopes).not.toContain(scope);
      }
    }
  });
});
