import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { pickSessionQuestions } from "@/lib/content/questionBank";
import { questions } from "@/lib/content/questions";
import { PUSHBACK_TRY_AGAIN } from "@/lib/content/pushbackCopy";
import * as liveTranscription from "./startLiveTranscription";
import {
  getSampleReport,
} from "@/lib/content/sampleReport";
import { CallScreen } from "./CallScreen";

vi.mock("@/lib/content/questionBank", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/content/questionBank")>();
  const { questions: locked } = await import("@/lib/content/questions");
  return {
    ...actual,
    pickSessionQuestions: vi.fn(() =>
      locked.map((question, index) => ({
        ...question,
        topic: actual.SESSION_TOPIC_ORDER[index],
      })),
    ),
  };
});

vi.mock("@/lib/content/followUpCheck", () => ({
  MAX_FOLLOW_UPS: 3,
  shouldOfferFollowUp: () => false,
}));

type FakeRecognitionInstance = {
  lang: string;
  onresult: ((event: { results: unknown[] }) => void) | null;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
};

describe("Call screen", () => {
  const getUserMedia = vi.fn();
  const fetchMock = vi.fn();
  const audioPlay = vi.fn();
  let capturedAudioSrcs: string[] = [];
  let endedHandlers: Array<() => void> = [];
  let recognitionInstances: FakeRecognitionInstance[] = [];

  beforeEach(() => {
    getUserMedia.mockResolvedValue({
      getTracks: () => [{ stop: vi.fn() }],
    } as unknown as MediaStream);
    fetchMock.mockResolvedValue(new Response(null, { status: 202 }));
    audioPlay.mockResolvedValue(undefined);
    capturedAudioSrcs = [];
    endedHandlers = [];
    recognitionInstances = [];

    class FakeAudio {
      src: string;
      constructor(src: string) {
        capturedAudioSrcs.push(src);
        this.src = src;
      }
      play = audioPlay;
      addEventListener = (event: string, handler: () => void) => {
        if (event === "ended") endedHandlers.push(handler);
      };
    }

    class DefaultFakeSpeechRecognition implements FakeRecognitionInstance {
      lang = "";
      interimResults = false;
      continuous = false;
      onresult: ((event: { results: unknown[] }) => void) | null = null;
      start = vi.fn();
      stop = vi.fn();
      constructor() {
        recognitionInstances.push(this);
      }
    }

    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("Audio", FakeAudio);
    vi.stubGlobal("SpeechRecognition", DefaultFakeSpeechRecognition);
    vi.stubGlobal("webkitSpeechRecognition", DefaultFakeSpeechRecognition);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    getUserMedia.mockReset();
    fetchMock.mockReset();
    audioPlay.mockReset();
    window.history.replaceState({}, "", "/");
    sessionStorage.clear();
  });

  async function startStudentTurn(user = userEvent.setup()) {
    render(<CallScreen homeHref="/" />);
    await waitFor(() => {
      expect(capturedAudioSrcs).toContain("/question-1.mp3");
    });
    await act(async () => {
      endedHandlers.splice(0).forEach((handler) => handler());
    });
    return user;
  }

  /** Presses Speak answer, delivers a passing transcript, then submits. */
  async function speakAndSubmit(
    user: ReturnType<typeof userEvent.setup>,
    transcript = "はい、そうです。",
  ) {
    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    await waitFor(() => {
      expect(recognitionInstances.length).toBeGreaterThan(0);
    });
    act(() => {
      const spoken = Object.assign([{ transcript }], { isFinal: true });
      recognitionInstances[recognitionInstances.length - 1]?.onresult?.({
        results: [spoken],
      });
    });
    await user.click(screen.getByRole("button", { name: /submit answer/i }));
  }

  async function completeLockedInterview(
    user: ReturnType<typeof userEvent.setup>,
  ) {
    for (const question of questions) {
      await waitFor(() => {
        expect(capturedAudioSrcs).toContain(`/question-${question.id}.mp3`);
      });
      await act(async () => {
        endedHandlers.splice(0).forEach((handler) => handler());
      });
      await speakAndSubmit(user, `答え${question.id}`);
    }
  }

  function hud() {
    return within(screen.getByTestId("language-hud"));
  }

  function mockLiveGradeAndSurvey(
    participantId?: string,
    studySave?: "saved" | "retry",
    surveyPost?: { status: number; body: Record<string, string> },
  ) {
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/study/auth")) {
        return Promise.resolve(
          new Response(JSON.stringify({ signedIn: Boolean(participantId) }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (participantId && String(input).includes("/api/study/me")) {
        return Promise.resolve(
          new Response(JSON.stringify({ participantId }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (String(input).includes("/api/score")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              studySave,
              saveReceipt: studySave === "retry" ? "signed-receipt" : undefined,
              report: {
                total: 88,
                scores: {
                  answerRelevance: { raw: 4, weight: 25, points: 25 },
                  contentCompleteness: { raw: 4, weight: 25, points: 25 },
                  japaneseClarity: { raw: 3, weight: 20, points: 15 },
                  grammarPoliteness: { raw: 3, weight: 20, points: 15 },
                  consistency: { raw: 3, weight: 10, points: 7.5 },
                },
                critiques: [
                  {
                    questionIndex: 0,
                    quote: "はじめまして",
                    explanation: "Use です/ます all the way through.",
                    rewrite: "はじめまして。",
                    category: "japaneseClarity",
                  },
                ],
                profileName: "Aung Min Khant",
                source: "grade",
                banner: null,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (String(input).includes("/api/survey")) {
        if (init?.method === "POST") {
          return Promise.resolve(new Response(
            surveyPost ? JSON.stringify(surveyPost.body) : null,
            { status: surveyPost?.status ?? 202 },
          ));
        }
        return Promise.resolve(
          new Response(JSON.stringify({ enabled: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });
  }

  it("renders both the student tile and the sensei tile on the light brand background", () => {
    render(<CallScreen homeHref="/" />);

    expect(screen.getByText("You")).toBeInTheDocument();
    expect(
      screen.getByText("Tanaka-sensei · AI · Admissions"),
    ).toBeInTheDocument();

    const root = screen.getByTestId("call-screen");
    expect(root).toHaveClass("text-eel");
    expect(root.className).toMatch(/linear-gradient/);
    expect(root).not.toHaveClass("bg-ink");
    expect(screen.getByRole("group", { name: "Language" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "English" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("confirms before ending the interview, then leaves for home", async () => {
    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    await user.click(screen.getByRole("button", { name: "End interview" }));

    const dialog = screen.getByRole("dialog", { name: "End interview" });
    expect(
      within(dialog).getByRole("link", { name: "End interview" }),
    ).toHaveAttribute("href", "/");

    await user.click(
      within(dialog).getByRole("button", { name: "Keep going" }),
    );
    expect(
      screen.queryByRole("dialog", { name: "End interview" }),
    ).not.toBeInTheDocument();
  });

  it("places Tanaka-sensei and the student as separate classroom tiles", () => {
    render(<CallScreen homeHref="/" />);

    const stage = screen.getByTestId("sensei-stage");
    const student = screen.getByTestId("student-stage");

    expect(stage).toContainElement(
      screen.getByText("Tanaka-sensei · AI · Admissions"),
    );
    expect(student).toContainElement(screen.getByText("You"));
    expect(stage).not.toContainElement(student);
    expect(student).not.toHaveClass("absolute");
    expect(student).toHaveClass("md:w-44");
  });

  it("locks the classroom to the viewport so the answer dock stays on screen", () => {
    render(<CallScreen homeHref="/" />);

    expect(screen.getByTestId("call-screen")).toHaveClass(
      "md:h-dvh",
      "md:overflow-hidden",
    );
    expect(screen.getByTestId("call-stage")).toHaveClass("flex-1", "min-h-0");
    expect(screen.getByTestId("sensei-tile")).toHaveClass("absolute", "inset-0");
    expect(screen.getByTestId("classroom-row")).toContainElement(
      screen.getByTestId("student-stage"),
    );
  });

  it("sidebar shows Question 1 of 3 and Sensei speaking with no scores", () => {
    render(<CallScreen homeHref="/" />);

    expect(screen.getByTestId("interview-sidebar")).toBeInTheDocument();
    expect(screen.getByText("Question 1 of 3")).toBeInTheDocument();
    expect(screen.getByText("Sensei speaking")).toBeInTheDocument();
    expect(
      screen.queryByText(/Ready|Almost Ready|Keep Practicing|score|rubric/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("report-critiques")).not.toBeInTheDocument();
  });

  it("still starts the interview (both tiles render, no crash) when camera permission is denied", async () => {
    getUserMedia.mockRejectedValue(new DOMException("Denied", "NotAllowedError"));

    render(<CallScreen homeHref="/" />);

    await waitFor(() => {
      expect(screen.getByText(/camera off/i)).toBeInTheDocument();
    });
    expect(
      screen.getByText("Tanaka-sensei · AI · Admissions"),
    ).toBeInTheDocument();
    expect(screen.getByText("You")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Language" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "English" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("explains a blocked microphone on the call screen instead of failing silently", async () => {
    getUserMedia.mockRejectedValue(new DOMException("Denied", "NotAllowedError"));

    render(<CallScreen homeHref="/" />);

    await waitFor(() => {
      expect(screen.getByTestId("call-device-notice")).toHaveTextContent(
        "Microphone is blocked",
      );
    });
  });

  it("does not request devices until saved preferences load", async () => {
    sessionStorage.setItem(
      "nmi-device-prefs",
      JSON.stringify({ cameraOn: false, micOn: false }),
    );

    render(<CallScreen homeHref="/" />);
    await act(async () => {});

    expect(getUserMedia).not.toHaveBeenCalled();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /mic/i }));
    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalled();
    });
  });

  it("on mount, starts playing Q1 audio without a join dialog and does not warm n8n", async () => {
    render(<CallScreen homeHref="/" />);

    await waitFor(() => {
      expect(capturedAudioSrcs).toContain("/question-1.mp3");
    });

    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).includes("/api/warm-n8n")),
    ).toBe(false);
    expect(screen.queryByRole("dialog", { name: /ready to join/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: /interview will start soon/i }),
    ).not.toBeInTheDocument();
  });

  it("HUD shows the active Question's Japanese while sensei speaks", async () => {
    render(<CallScreen homeHref="/" />);

    await waitFor(() => {
      expect(screen.getByTestId("language-hud")).toBeInTheDocument();
    });
    expect(hud().getByText(questions[0].japanese)).toBeInTheDocument();
    expect(screen.getByTestId("sensei-stage")).toContainElement(
      screen.getByTestId("language-hud"),
    );
    expect(
      screen.queryByText(questions[0].englishTranslation),
    ).not.toBeInTheDocument();
  });

  it("after sensei audio ends, the waveform switches to the student and the Question subtitle stays", async () => {
    await startStudentTurn();

    expect(screen.getByTestId("waveform")).toHaveClass("bg-feather");
    expect(hud().getByText(questions[0].japanese)).toBeInTheDocument();
    expect(
      hud().getByText(questions[0].englishTranslation),
    ).toBeInTheDocument();
    expect(screen.getByTestId("language-hud").textContent).not.toMatch(
      /[\u1000-\u109F]/,
    );
  });

  it("MM shows Burmese on the student-turn HUD instead of English", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: "မြန်မာ" }));

    expect(hud().getByText(questions[0].japanese)).toBeInTheDocument();
    expect(hud().getByText(questions[0].burmeseTranslation)).toBeInTheDocument();
    expect(
      hud().queryByText(questions[0].englishTranslation),
    ).not.toBeInTheDocument();
  });

  it("during the student turn, Speak answer is shown and Submit is not until Speak is chosen", async () => {
    await startStudentTurn();

    expect(
      screen.getByRole("button", { name: /speak answer/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /submit answer/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /type answer/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByText("Interview complete")).not.toBeInTheDocument();
    expect(screen.getByTestId("answer-dock")).toHaveClass("shrink-0");
  });

  it("Speak answer becomes a recording control after it is chosen", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /speak answer/i }));

    expect(
      screen.getByRole("button", { name: /pause listening/i }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("speak-answer-recording")).toBeInTheDocument();
    expect(screen.queryByTestId("speak-answer-glow")).not.toBeInTheDocument();
  });

  it("shows a Submit answer button once Speak answer is chosen", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /speak answer/i }));

    expect(
      screen.getByRole("button", { name: /submit answer/i }),
    ).toBeInTheDocument();
  });

  it("Answer again during the first Speak returns to Speak answer", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    const redo = within(screen.getByTestId("answer-dock")).getByRole(
      "button",
      { name: /answer again/i },
    );
    expect(redo).toBeInTheDocument();
    expect(redo).toHaveTextContent(/answer again/i);
    expect(screen.queryByText("1 retry")).not.toBeInTheDocument();

    await user.click(redo);

    expect(
      screen.getByRole("button", { name: /speak answer/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /answer again/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /submit answer/i }),
    ).not.toBeInTheDocument();
  });

  it("does not show Answer again after it was used on this Question", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    await user.click(screen.getByRole("button", { name: /answer again/i }));
    await user.click(screen.getByRole("button", { name: /speak answer/i }));

    expect(
      screen.queryByRole("button", { name: /answer again/i }),
    ).not.toBeInTheDocument();
  });

  it("Answer again is available again on the next Question", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    await user.click(screen.getByRole("button", { name: /answer again/i }));
    await speakAndSubmit(user, "はじめまして");

    await waitFor(() => {
      expect(hud().getByText(questions[1].japanese)).toBeInTheDocument();
    });
    await act(async () => {
      endedHandlers.splice(0).forEach((handler) => handler());
    });
    await user.click(screen.getByRole("button", { name: /speak answer/i }));

    expect(
      screen.getByRole("button", { name: /answer again/i }),
    ).toBeInTheDocument();
  });

  it("Hear again on idle replays the Question without leaving the student turn", async () => {
    const user = await startStudentTurn();

    expect(
      within(screen.getByTestId("language-hud")).getByRole("button", {
        name: /hear again/i,
      }),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("answer-dock")).queryByRole("button", {
        name: /hear again/i,
      }),
    ).not.toBeInTheDocument();
    expect(capturedAudioSrcs.filter((src) => src === "/question-1.mp3")).toHaveLength(
      1,
    );
    await user.click(screen.getByRole("button", { name: /hear again/i }));

    expect(capturedAudioSrcs.filter((src) => src === "/question-1.mp3")).toHaveLength(
      2,
    );
    expect(
      screen.getByRole("button", { name: /speak answer/i }),
    ).toBeInTheDocument();
    await act(async () => {
      endedHandlers.splice(0).forEach((handler) => handler());
    });
    expect(
      screen.getByRole("button", { name: /speak answer/i }),
    ).toBeInTheDocument();
  });

  it("disables Submit answer while the live commit is pending", async () => {
    const startLive = vi
      .spyOn(liveTranscription, "startLiveTranscriptionSession")
      .mockResolvedValue({
        stop: vi.fn(),
        setPaused: vi.fn(),
        commit: vi.fn(),
        getTranscript: () => "こんにちは。",
      });

    const user = await startStudentTurn();
    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    await act(async () => {
      await Promise.resolve();
    });

    const submit = screen.getByRole("button", { name: /submit answer/i });
    expect(submit).toBeEnabled();
    vi.useFakeTimers();
    fireEvent.click(submit);
    expect(submit).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    vi.useRealTimers();
    startLive.mockRestore();
  });

  it("shows a Listening live transcript after Speak answer", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /speak answer/i }));

    expect(screen.getByTestId("live-transcript")).toHaveTextContent("Listening");
  });

  it("pauses listening when the recording control is clicked", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    await user.click(screen.getByRole("button", { name: /pause listening/i }));

    expect(screen.getByTestId("speak-answer-paused")).toBeInTheDocument();
    expect(screen.getByTestId("live-transcript")).toHaveTextContent("Paused");
  });

  it("shows Hear again when listening is paused, not while listening", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    expect(
      screen.queryByRole("button", { name: /hear again/i }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /pause listening/i }));
    expect(
      within(screen.getByTestId("language-hud")).getByRole("button", {
        name: /hear again/i,
      }),
    ).toBeInTheDocument();
  });

  it("does not show a recording control just because the mic is off", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /mic on/i }));

    expect(
      screen.queryByTestId("speak-answer-recording"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /speak answer/i }),
    ).toBeInTheDocument();
  });

  it("a passing Speak submit advances to the next Question's Japanese HUD caption", async () => {
    const user = await startStudentTurn();

    await speakAndSubmit(user, "はじめまして");

    await waitFor(() => {
      expect(hud().getByText(questions[1].japanese)).toBeInTheDocument();
    });
  });

  it("sidebar lists each submitted turn in order and shows Question 2 of 3", async () => {
    const user = await startStudentTurn();

    await speakAndSubmit(user, "はじめまして");

    const sidebar = within(screen.getByTestId("interview-sidebar"));
    await waitFor(() => {
      expect(sidebar.getByText("Question 2 of 3")).toBeInTheDocument();
    });
    const items = sidebar.getAllByRole("listitem");
    expect(items[0]).toHaveTextContent(questions[0].japanese);
    expect(items[1]).toHaveTextContent("はじめまして");
    expect(items[2]).toHaveTextContent(questions[1].japanese);
    expect(sidebar.getByText("Sensei speaking")).toBeInTheDocument();
  });

  it("sidebar does not list a rejected Speak attempt 1", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    act(() => {
      const spoken = Object.assign([{ transcript: "hello" }], { isFinal: true });
      recognitionInstances[0]?.onresult?.({ results: [spoken] });
    });
    await user.click(screen.getByRole("button", { name: /submit answer/i }));

    expect(hud().getByText(questions[0].japanese)).toBeInTheDocument();
    const sidebar = within(screen.getByTestId("interview-sidebar"));
    expect(sidebar.getByText("Question 1 of 3")).toBeInTheDocument();
    expect(sidebar.queryByText("hello")).not.toBeInTheDocument();
  });

  it("empty Speak answer submit does not skip the Question", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    await user.click(screen.getByRole("button", { name: /submit answer/i }));

    expect(hud().getByText(questions[0].japanese)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /speak answer/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /type answer/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("keeps the Question Japanese and shows one English try-again notice above the interviewer", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    await user.click(screen.getByRole("button", { name: /submit answer/i }));

    expect(hud().getByText(questions[0].japanese)).toBeInTheDocument();
    expect(
      hud().queryByText(PUSHBACK_TRY_AGAIN.english),
    ).not.toBeInTheDocument();
    expect(
      hud().queryByText(PUSHBACK_TRY_AGAIN.japanese),
    ).not.toBeInTheDocument();
    expect(
      hud().queryByText(PUSHBACK_TRY_AGAIN.burmese),
    ).not.toBeInTheDocument();

    const banner = screen.getByRole("status");
    expect(banner).toHaveTextContent(PUSHBACK_TRY_AGAIN.english);
    expect(banner).not.toHaveTextContent(PUSHBACK_TRY_AGAIN.japanese);
    expect(banner).not.toHaveTextContent(PUSHBACK_TRY_AGAIN.burmese);
    const stage = screen.getByTestId("call-stage");
    expect(
      banner.compareDocumentPosition(stage) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
  });

  it("hides the try-again notice on the first live Speak caption", async () => {
    const user = await startStudentTurn();

    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    await user.click(screen.getByRole("button", { name: /submit answer/i }));
    expect(screen.getByRole("status")).toHaveTextContent(
      PUSHBACK_TRY_AGAIN.english,
    );

    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    await waitFor(() => {
      expect(recognitionInstances.length).toBeGreaterThan(0);
    });
    act(() => {
      const spoken = Object.assign([{ transcript: "は" }], { isFinal: false });
      recognitionInstances[recognitionInstances.length - 1]?.onresult?.({
        results: [spoken],
      });
    });

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("does not keep the try-again notice after the Interview advances", async () => {
    const user = await startStudentTurn();

    await speakAndSubmit(user, "はじめまして");

    await waitFor(() => {
      expect(hud().getByText(questions[1].japanese)).toBeInTheDocument();
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(
      screen.queryByText(PUSHBACK_TRY_AGAIN.english),
    ).not.toBeInTheDocument();
  });

  it("skips the Question after 3 failing Speak attempts and still advances", async () => {
    const user = await startStudentTurn();

    // Attempt 1: empty
    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    await user.click(screen.getByRole("button", { name: /submit answer/i }));

    // Attempt 2: fails the kana check
    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    act(() => {
      const spoken = Object.assign([{ transcript: "hello" }], { isFinal: true });
      recognitionInstances[recognitionInstances.length - 1]?.onresult?.({
        results: [spoken],
      });
    });
    await user.click(screen.getByRole("button", { name: /submit answer/i }));

    // Attempt 3: fails again — the Question is skipped, not force-stored
    await user.click(screen.getByRole("button", { name: /speak answer/i }));
    act(() => {
      const spoken = Object.assign([{ transcript: "still hello" }], {
        isFinal: true,
      });
      recognitionInstances[recognitionInstances.length - 1]?.onresult?.({
        results: [spoken],
      });
    });
    await user.click(screen.getByRole("button", { name: /submit answer/i }));

    await waitFor(() => {
      expect(hud().getByText(questions[1].japanese)).toBeInTheDocument();
    });
    const sidebar = within(screen.getByTestId("interview-sidebar"));
    expect(sidebar.getByText("(No answer captured)")).toBeInTheDocument();
  });

  it("shows a live Japanese HUD caption from browser speech after Speak answer", async () => {
    const user = await startStudentTurn();
    await user.click(screen.getByRole("button", { name: /speak answer/i }));

    await waitFor(() => {
      expect(recognitionInstances[0]?.start).toHaveBeenCalled();
    });

    act(() => {
      const spoken = Object.assign([{ transcript: "こんにちは" }], {
        isFinal: false,
      });
      recognitionInstances[0]?.onresult?.({ results: [spoken] });
    });

    expect(hud().getByText(questions[0].japanese)).toBeInTheDocument();
    expect(screen.getByText("こんにちは")).toBeInTheDocument();
  });

  it("shows a live student transcript without calling /api/translate", async () => {
    const user = await startStudentTurn();
    await user.click(screen.getByRole("button", { name: /speak answer/i }));

    await waitFor(() => {
      expect(recognitionInstances[0]?.start).toHaveBeenCalled();
    });

    act(() => {
      const spoken = Object.assign([{ transcript: "こんにちは" }], {
        isFinal: false,
      });
      recognitionInstances[0]?.onresult?.({ results: [spoken] });
    });

    expect(screen.getByTestId("live-transcript")).toHaveTextContent("こんにちは");
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).includes("/api/translate")),
    ).toBe(false);
  });

  it("does not call /api/translate after a Speak answer is submitted", async () => {
    const user = await startStudentTurn();
    await speakAndSubmit(user, "はじめまして");

    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).includes("/api/translate")),
    ).toBe(false);
  });

  it("does not POST /api/scribe after spoken submit, then shows Q2", async () => {
    const recorded = new Blob([new Uint8Array([7, 7, 7])], { type: "audio/webm" });
    class FakeMediaRecorder {
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start = vi.fn();
      stop = () => {
        this.ondataavailable?.({ data: recorded });
        this.onstop?.();
      };
      constructor() {}
    }
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/translate")) {
        return Promise.resolve(
          new Response(JSON.stringify({ english: "Hello." }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });

    const user = await startStudentTurn();
    await user.click(screen.getByRole("button", { name: /speak answer/i }));

    await waitFor(() => {
      expect(recognitionInstances[0]?.start).toHaveBeenCalled();
    });

    act(() => {
      const spoken = Object.assign([{ transcript: "こんにちは" }], {
        isFinal: true,
      });
      recognitionInstances[0]?.onresult?.({ results: [spoken] });
    });
    await user.click(screen.getByRole("button", { name: /submit answer/i }));

    await waitFor(() => {
      expect(hud().getByText(questions[1].japanese)).toBeInTheDocument();
    });

    expect(
      fetchMock.mock.calls.filter((call) =>
        String(call[0]).includes("/api/scribe"),
      ),
    ).toHaveLength(0);
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.queryByText(/scoring|waiting|scribe/i)).not.toBeInTheDocument();
  });

  it("does not POST /api/scribe for a failing Speak attempt 1", async () => {
    const recorded = new Blob([new Uint8Array([7, 7, 7])], { type: "audio/webm" });
    class FakeMediaRecorder {
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start = vi.fn();
      stop = () => {
        this.ondataavailable?.({ data: recorded });
        this.onstop?.();
      };
      constructor() {}
    }
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

    const user = await startStudentTurn();
    await user.click(screen.getByRole("button", { name: /speak answer/i }));

    await waitFor(() => {
      expect(recognitionInstances[0]?.start).toHaveBeenCalled();
    });

    act(() => {
      const spoken = Object.assign([{ transcript: "hello" }], {
        isFinal: true,
      });
      recognitionInstances[0]?.onresult?.({ results: [spoken] });
    });
    await user.click(screen.getByRole("button", { name: /submit answer/i }));

    expect(hud().getByText(questions[0].japanese)).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.filter((call) =>
        String(call[0]).includes("/api/scribe"),
      ),
    ).toHaveLength(0);
  });

  it("POSTs /api/score once after Q3 when answers are ready, without showing scores", async () => {
    mockLiveGradeAndSurvey();
    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    for (const question of questions) {
      await waitFor(() => {
        expect(capturedAudioSrcs).toContain(`/question-${question.id}.mp3`);
      });
      await act(async () => {
        endedHandlers.splice(0).forEach((handler) => handler());
      });
      await speakAndSubmit(user, `答え${question.id}`);
    }

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/score",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            answers: [
              {
                questionIndex: 0,
                questionId: 1,
                topic: "selfIntroduction",
                questionJapanese: questions[0].japanese,
                transcript: "答え1",
                pushbackCount: 0,
              },
              {
                questionIndex: 1,
                questionId: 2,
                topic: "motivationJapan",
                questionJapanese: questions[1].japanese,
                transcript: "答え2",
                pushbackCount: 0,
              },
              {
                questionIndex: 2,
                questionId: 3,
                topic: "futurePlan",
                questionJapanese: questions[2].japanese,
                transcript: "答え3",
                pushbackCount: 0,
              },
            ],
          }),
        }),
      );
    });
    expect(
      fetchMock.mock.calls.filter((call) => String(call[0]) === "/api/score"),
    ).toHaveLength(1);
    await waitFor(() => {
      expect(screen.getByTestId("interview-report")).toBeInTheDocument();
    });
  });

  it("shows scoring unavailable when /api/score returns a null report, with no sample progress report", async () => {
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (String(input).includes("/api/score")) {
        return Promise.resolve(
          new Response(JSON.stringify({ report: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    for (const question of questions) {
      await waitFor(() => {
        expect(capturedAudioSrcs).toContain(`/question-${question.id}.mp3`);
      });
      await act(async () => {
        endedHandlers.splice(0).forEach((handler) => handler());
      });
      await speakAndSubmit(user, `答え${question.id}`);
    }

    await waitFor(() => {
      expect(screen.getByTestId("scoring-unavailable")).toBeInTheDocument();
    });
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("interview-report")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Practice progress/),
    ).not.toBeInTheDocument();
  });

  it("shows the grading state while /api/score is still pending", async () => {
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (String(input).includes("/api/score")) {
        return new Promise(() => {});
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);
    await completeLockedInterview(user);

    expect(await screen.findByTestId("grading-screen")).toBeInTheDocument();
    expect(screen.queryByTestId("interview-report")).not.toBeInTheDocument();
  });

  it("releases camera and microphone streams on the grading screen", async () => {
    const cameraTrack = { stop: vi.fn() };
    const micTrack = { stop: vi.fn() };
    getUserMedia.mockImplementation(
      async (constraints: MediaStreamConstraints) =>
        constraints.video
          ? ({ getTracks: () => [cameraTrack] } as unknown as MediaStream)
          : ({ getTracks: () => [micTrack] } as unknown as MediaStream),
    );
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (String(input).includes("/api/score")) {
        return new Promise(() => {});
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);
    await completeLockedInterview(user);

    expect(await screen.findByTestId("grading-screen")).toBeInTheDocument();
    await waitFor(() => {
      expect(cameraTrack.stop).toHaveBeenCalled();
      expect(micTrack.stop).toHaveBeenCalled();
    });
  });

  it("releases camera and microphone streams on the report screen", async () => {
    const cameraTrack = { stop: vi.fn() };
    const micTrack = { stop: vi.fn() };
    getUserMedia.mockImplementation(
      async (constraints: MediaStreamConstraints) =>
        constraints.video
          ? ({ getTracks: () => [cameraTrack] } as unknown as MediaStream)
          : ({ getTracks: () => [micTrack] } as unknown as MediaStream),
    );
    mockLiveGradeAndSurvey();

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);
    await completeLockedInterview(user);

    expect(await screen.findByTestId("interview-report")).toBeInTheDocument();
    await waitFor(() => {
      expect(cameraTrack.stop).toHaveBeenCalled();
      expect(micTrack.stop).toHaveBeenCalled();
    });
  });

  it("releases devices enabled during the interview when it ends", async () => {
    sessionStorage.setItem(
      "nmi-device-prefs",
      JSON.stringify({ cameraOn: false, micOn: false }),
    );
    const cameraTrack = { stop: vi.fn() };
    const micTrack = { stop: vi.fn() };
    getUserMedia.mockImplementation(
      async (constraints: MediaStreamConstraints) =>
        constraints.video
          ? ({ getTracks: () => [cameraTrack] } as unknown as MediaStream)
          : ({ getTracks: () => [micTrack] } as unknown as MediaStream),
    );
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (String(input).includes("/api/score")) {
        return new Promise(() => {});
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    await user.click(screen.getByRole("button", { name: /camera/i }));
    await user.click(screen.getByRole("button", { name: /mic/i }));
    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalledTimes(2);
    });

    await completeLockedInterview(user);

    expect(await screen.findByTestId("grading-screen")).toBeInTheDocument();
    await waitFor(() => {
      expect(cameraTrack.stop).toHaveBeenCalled();
      expect(micTrack.stop).toHaveBeenCalled();
    });
  });

  it("shows the same grading state for a guest run", async () => {
    window.history.replaceState({}, "", "/call?guest=1");
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (String(input).includes("/api/score")) {
        return new Promise(() => {});
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);
    await completeLockedInterview(user);

    expect(await screen.findByTestId("grading-screen")).toBeInTheDocument();
  });

  it("sends the report's Back to home to the resolved home", async () => {
    mockLiveGradeAndSurvey();
    const user = userEvent.setup();
    render(<CallScreen homeHref="/join?from=T1" />);

    await completeLockedInterview(user);

    await waitFor(() => {
      expect(screen.getByTestId("interview-report")).toBeInTheDocument();
    });
    expect(
      screen.getByRole("link", { name: /back to home/i }),
    ).toHaveAttribute("href", "/join?from=T1");
  });

  it("ends the interview at the resolved invite landing", async () => {
    const user = userEvent.setup();
    render(<CallScreen homeHref="/join?from=T1" />);
    await user.click(screen.getByRole("button", { name: /end interview/i }));
    expect(screen.getByRole("link", { name: /end interview/i })).toHaveAttribute("href", "/join?from=T1");
  });

  it("does not show the scoring-unavailable banner when /api/score returns a live report", async () => {
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (String(input).includes("/api/score")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              report: {
                total: 88,
                scores: {
                  answerRelevance: { raw: 4, weight: 25, points: 25 },
                  contentCompleteness: { raw: 4, weight: 25, points: 25 },
                  japaneseClarity: { raw: 3, weight: 20, points: 15 },
                  grammarPoliteness: { raw: 3, weight: 20, points: 15 },
                  consistency: { raw: 3, weight: 10, points: 7.5 },
                },
                critiques: [
                  {
                    questionIndex: 0,
                    quote: "はじめまして",
                    explanation: "Use です/ます all the way through.",
                    rewrite: "はじめまして。",
                    category: "japaneseClarity",
                  },
                ],
                profileName: "Aung Min Khant",
                source: "grade",
                banner: null,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    for (const question of questions) {
      await waitFor(() => {
        expect(capturedAudioSrcs).toContain(`/question-${question.id}.mp3`);
      });
      await act(async () => {
        endedHandlers.splice(0).forEach((handler) => handler());
      });
      await speakAndSubmit(user, `答え${question.id}`);
    }

    await waitFor(() => {
      expect(screen.getByTestId("interview-report")).toBeInTheDocument();
    });
    expect(
      screen.queryByText("Scoring unavailable — sample report."),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("report-progress")).toHaveTextContent("88%");
  });

  it("shows the live practice report after Q3 when /api/score returns a report", async () => {
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (String(input).includes("/api/score")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              report: {
                total: 88,
                scores: {
                  answerRelevance: { raw: 4, weight: 25, points: 25 },
                  contentCompleteness: { raw: 4, weight: 25, points: 25 },
                  japaneseClarity: { raw: 3, weight: 20, points: 15 },
                  grammarPoliteness: { raw: 3, weight: 20, points: 15 },
                  consistency: { raw: 3, weight: 10, points: 7.5 },
                },
                critiques: [
                  {
                    questionIndex: 0,
                    quote: "はじめまして",
                    explanation: "Use です/ます all the way through.",
                    rewrite: "はじめまして。",
                    category: "japaneseClarity",
                  },
                ],
                profileName: "Aung Min Khant",
                source: "grade",
                banner: null,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    expect(screen.queryByTestId("interview-report")).not.toBeInTheDocument();

    for (const question of questions) {
      await waitFor(() => {
        expect(capturedAudioSrcs).toContain(`/question-${question.id}.mp3`);
      });
      await act(async () => {
        endedHandlers.splice(0).forEach((handler) => handler());
      });
      await speakAndSubmit(user, `答え${question.id}`);
    }

    await waitFor(() => {
      expect(screen.getByTestId("interview-report")).toBeInTheDocument();
    });
    expect(screen.getByText("AI Interview Practice Feedback")).toBeInTheDocument();
    expect(screen.getByTestId("report-progress")).toHaveTextContent("88%");
    expect(screen.getByText("Practice progress")).toBeInTheDocument();
    expect(
      screen.queryByText("Scoring unavailable — sample report."),
    ).not.toBeInTheDocument();
  });

  it("shows an honest mid-practice live report", async () => {
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (String(input).includes("/api/score")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              report: {
                total: 73,
                scores: {
                  answerRelevance: { raw: 3, weight: 25, points: 18.75 },
                  contentCompleteness: { raw: 3, weight: 25, points: 18.75 },
                  japaneseClarity: { raw: 3, weight: 20, points: 15 },
                  grammarPoliteness: { raw: 3, weight: 20, points: 15 },
                  consistency: { raw: 2, weight: 10, points: 5 },
                },
                critiques: [
                  {
                    questionIndex: 0,
                    quote: "はじめまして",
                    explanation: "Add one concrete study hour.",
                    rewrite: "はじめまして。",
                    category: "contentCompleteness",
                  },
                ],
                profileName: "Aung Min Khant",
                source: "grade",
                banner: null,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    for (const question of questions) {
      await waitFor(() => {
        expect(capturedAudioSrcs).toContain(`/question-${question.id}.mp3`);
      });
      await act(async () => {
        endedHandlers.splice(0).forEach((handler) => handler());
      });
      await speakAndSubmit(user, `答え${question.id}`);
    }

    await waitFor(() => {
      expect(screen.getByTestId("interview-report")).toBeInTheDocument();
    });
    expect(screen.getByTestId("report-progress")).toHaveTextContent("73%");
    expect(screen.queryByText("88%")).not.toBeInTheDocument();
  });

  it("shows the mic-trouble screen instead of a report when every Question was skipped", async () => {
    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    for (const question of questions) {
      await waitFor(() => {
        expect(capturedAudioSrcs).toContain(`/question-${question.id}.mp3`);
      });
      await act(async () => {
        endedHandlers.splice(0).forEach((handler) => handler());
      });
      // Every attempt fails the kana check, so all 3 attempts are used and
      // the Question is skipped rather than force-stored.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await user.click(screen.getByRole("button", { name: /speak answer/i }));
        act(() => {
          const spoken = Object.assign([{ transcript: "hello" }], {
            isFinal: true,
          });
          recognitionInstances[recognitionInstances.length - 1]?.onresult?.({
            results: [spoken],
          });
        });
        await user.click(screen.getByRole("button", { name: /submit answer/i }));
      }
    }

    await waitFor(() => {
      expect(screen.getByTestId("mic-trouble-screen")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("interview-report")).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]) === "/api/score"),
    ).toBe(false);
  });

  it("still shows the report and POSTs /api/score when at least one Question was answered", async () => {
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (String(input).includes("/api/score")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              report: getSampleReport(null),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    await waitFor(() => {
      expect(capturedAudioSrcs).toContain("/question-1.mp3");
    });
    await act(async () => {
      endedHandlers.splice(0).forEach((handler) => handler());
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await user.click(screen.getByRole("button", { name: /speak answer/i }));
      act(() => {
        const spoken = Object.assign([{ transcript: "hello" }], {
          isFinal: true,
        });
        recognitionInstances[recognitionInstances.length - 1]?.onresult?.({
          results: [spoken],
        });
      });
      await user.click(screen.getByRole("button", { name: /submit answer/i }));
    }

    for (const question of questions.slice(1)) {
      await waitFor(() => {
        expect(capturedAudioSrcs).toContain(`/question-${question.id}.mp3`);
      });
      await act(async () => {
        endedHandlers.splice(0).forEach((handler) => handler());
      });
      await speakAndSubmit(user, `答え${question.id}`);
    }

    await waitFor(() => {
      expect(screen.getByTestId("interview-report")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("mic-trouble-screen")).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]) === "/api/score"),
    ).toBe(true);
  });

  it("shows Help the study and the session id after the report without opening the dialog immediately", async () => {
    mockLiveGradeAndSurvey("P001", "saved");

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" attemptToken="signed-attempt" />);
    await completeLockedInterview(user);

    await waitFor(() => {
      expect(screen.getByTestId("interview-report")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /help the study/i }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByTestId("usefulness-step")).not.toBeInTheDocument();
    expect(screen.getByTestId("session-id").textContent).toMatch(
      /^P-[A-HJ-NP-Z2-9]{4}$/,
    );
  });

  it("sends a participant attempt to grading without a separate study save", async () => {
    mockLiveGradeAndSurvey("P001");
    const user = userEvent.setup();
    render(<CallScreen homeHref="/" attemptToken="signed-attempt" />);
    await completeLockedInterview(user);

    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/score")).toBe(true);
    });
    const scoreCall = fetchMock.mock.calls.find(([url]) => String(url) === "/api/score")!;
    const body = JSON.parse(String(scoreCall[1]?.body));
    expect(body.attemptToken).toBe("signed-attempt");
    expect(body.answers).toHaveLength(3);
    expect(body.answers[0].status).toBe("answered");
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/study/save")).toBe(false);
  });

  it("keeps a failed participant save visible and lets the learner retry", async () => {
    mockLiveGradeAndSurvey("P001", "retry");
    const user = userEvent.setup();
    render(<CallScreen homeHref="/" attemptToken="signed-attempt" />);
    await completeLockedInterview(user);

    const retry = await screen.findByRole("button", { name: /retry saving/i });
    expect(screen.getByText(/could not save this interview/i)).toBeInTheDocument();
    await user.click(retry);
    await waitFor(() => {
      expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/study/save-report")).toHaveLength(1);
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/score")).toHaveLength(1);
  });

  it("gives a Guest the 3 locked Questions and does not draw the topic bank", async () => {
    vi.mocked(pickSessionQuestions).mockClear();
    window.history.pushState({}, "", "/call?guest=1");

    render(<CallScreen homeHref="/" />);

    await waitFor(() => {
      expect(screen.getByText("Question 1 of 3")).toBeInTheDocument();
    });
    expect(pickSessionQuestions).not.toHaveBeenCalled();
  });

  it("draws the topic bank for a Participant classroom", async () => {
    vi.mocked(pickSessionQuestions).mockClear();
    window.history.pushState({}, "", "/call");

    render(<CallScreen homeHref="/" />);

    await waitFor(() => {
      expect(pickSessionQuestions).toHaveBeenCalled();
    });
  });

  it("keeps Try as guest as Guest even if a leftover Participant session exists", async () => {
    mockLiveGradeAndSurvey("P001");
    window.history.pushState({}, "", "/call?guest=1");

    render(<CallScreen homeHref="/" />);

    await expect(
      screen.findByText("Participant P001", {}, { timeout: 400 }),
    ).rejects.toThrow();
    expect(
      screen.queryByText(/guest practice is not saved/i),
    ).not.toBeInTheDocument();
  });

  it("shows Participant P001 after a consented Join", async () => {
    mockLiveGradeAndSurvey("P001");
    window.history.pushState({}, "", "/call");

    render(<CallScreen homeHref="/" />);

    await waitFor(() => {
      expect(screen.getByText("Participant P001")).toBeInTheDocument();
    });
  });

  it("does not show Help the study on a Try as guest report", async () => {
    mockLiveGradeAndSurvey();
    window.history.pushState({}, "", "/call?guest=1");

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);
    await completeLockedInterview(user);

    await waitFor(() => {
      expect(screen.getByTestId("session-id").textContent).toMatch(
        /^G-[A-HJ-NP-Z2-9]{4}$/,
      );
    });
    expect(
      screen.queryByRole("button", { name: /help the study/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("usefulness-step")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: /help the study/i }),
    ).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).includes("/api/survey")),
    ).toBe(false);
    expect(
      screen.getByRole("button", { name: /request the full interview/i }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("full-session-request")).not.toBeInTheDocument();
  });

  it("does not offer a survey to a signed-in guest without a saved attempt", async () => {
    mockLiveGradeAndSurvey("P001");
    window.history.pushState({}, "", "/call?guest=1");

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);
    await completeLockedInterview(user);

    await screen.findByTestId("interview-report");
    expect(
      screen.queryByRole("button", { name: /help the study/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("session-id").textContent).toMatch(/^G-/);
  });

  it("asks for an email from the Guest report and stays quiet after a send this visit", async () => {
    window.history.pushState({}, "", "/call?guest=1");
    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    await user.click(screen.getByRole("button", { name: /skip interview/i }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /request the full interview/i }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByTestId("full-session-request")).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /request the full interview/i }),
    );
    expect(
      screen.getByRole("dialog", { name: /ask for the full interview/i }),
    ).toBeInTheDocument();
    await user.type(screen.getByRole("textbox", { name: /email/i }), "ada@example.com");
    await user.click(screen.getByRole("button", { name: /^send$/i }));

    expect(
      screen.getByRole("dialog", { name: /you will get an email/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /request the full interview/i }),
    ).not.toBeInTheDocument();
  });

  it("skips the Guest report email ask when this visit already sent", async () => {
    sessionStorage.setItem("nihongo-full-session-request", "sent");
    window.history.pushState({}, "", "/call?guest=1");
    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    await user.click(screen.getByRole("button", { name: /skip interview/i }));
    await waitFor(() => {
      expect(screen.getByTestId("interview-report")).toBeInTheDocument();
    });
    expect(
      screen.queryByRole("button", { name: /request the full interview/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("full-session-request")).not.toBeInTheDocument();
  });

  it("tags a Guest Interview with a G- session code even if study/me still has P001", async () => {
    mockLiveGradeAndSurvey("P001");
    window.history.pushState({}, "", "/call?guest=1");

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);
    await completeLockedInterview(user);

    await waitFor(() => {
      expect(screen.getByTestId("session-id").textContent).toMatch(
        /^G-[A-HJ-NP-Z2-9]{4}$/,
      );
    });
    expect(screen.queryByText("Participant P001")).not.toBeInTheDocument();
  });

  it("tags a Participant Interview with a P- session code, not a UUID", async () => {
    mockLiveGradeAndSurvey("P001");

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);
    await completeLockedInterview(user);

    await waitFor(
      () => {
        expect(screen.getByTestId("session-id").textContent).toMatch(
          /^P-[A-HJ-NP-Z2-9]{4}$/,
        );
      },
      { timeout: 2000 },
    );
  });

  it("lets Help the study open and reopen the Usefulness dialog after Close", async () => {
    mockLiveGradeAndSurvey("P001", "saved");

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" attemptToken="signed-attempt" />);
    await completeLockedInterview(user);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /help the study/i }),
      ).toBeInTheDocument();
    });
    expect(
      screen.queryByRole("dialog", { name: /help the study/i }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /help the study/i }));
    expect(
      screen.getByRole("dialog", { name: /help the study/i }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /close/i }));
    expect(
      screen.queryByRole("dialog", { name: /help the study/i }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /help the study/i }));
    expect(
      screen.getByRole("dialog", { name: /help the study/i }),
    ).toBeInTheDocument();
  });

  it("hides Help the study after Usefulness Submit", async () => {
    mockLiveGradeAndSurvey("P001", "saved");

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" attemptToken="signed-attempt" />);
    await completeLockedInterview(user);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /help the study/i }),
      ).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /help the study/i }));

    for (const radio of screen
      .getAllByRole("radio")
      .filter((el) => (el as HTMLInputElement).value === "4")) {
      await user.click(radio);
    }
    await user.click(screen.getByRole("button", { name: /^submit$/i }));

    await waitFor(() => expect(
      screen.queryByRole("dialog", { name: /help the study/i }),
    ).not.toBeInTheDocument());
    expect(
      screen.queryByRole("button", { name: /help the study/i }),
    ).not.toBeInTheDocument();
    const surveyPost = fetchMock.mock.calls.find((call) =>
      String(call[0]).includes("/api/survey") && (call[1] as RequestInit | undefined)?.method === "POST",
    );
    expect(JSON.parse((surveyPost?.[1] as RequestInit).body as string)).toEqual({
      attemptToken: "signed-attempt",
      survey: expect.objectContaining({ skipped: false }),
    });
  });

  it("keeps retry available when the survey route rejects before forwarding", async () => {
    mockLiveGradeAndSurvey("P001", "saved", { status: 409, body: { error: "not saved" } });
    const user = userEvent.setup();
    render(<CallScreen homeHref="/" attemptToken="signed-attempt" />);
    await completeLockedInterview(user);
    await user.click(await screen.findByRole("button", { name: /help the study/i }));
    for (const radio of screen.getAllByRole("radio")
      .filter((el) => (el as HTMLInputElement).value === "4")) {
      await user.click(radio);
    }
    await user.click(screen.getByRole("button", { name: /^submit$/i }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/please try again/i));
    expect(screen.getByRole("button", { name: /^submit$/i })).toBeEnabled();
  });

  it("keeps Help the study on a Skip interview sample report after Close", async () => {
    mockLiveGradeAndSurvey("P001");

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    await user.click(screen.getByRole("button", { name: /skip interview/i }));
    await waitFor(() => {
      expect(screen.getByTestId("interview-report")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /help the study/i }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByTestId("usefulness-step")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /help the study/i }));
    expect(
      screen.getByRole("dialog", { name: /help the study/i }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /close/i }));
    expect(
      screen.queryByRole("dialog", { name: /help the study/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /help the study/i }),
    ).toBeInTheDocument();
  });

  it("finishes a preview survey locally without posting it", async () => {
    mockLiveGradeAndSurvey("P001");
    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    await user.click(screen.getByRole("button", { name: /skip interview/i }));
    await user.click(await screen.findByRole("button", { name: /help the study/i }));
    await user.click(screen.getByRole("button", { name: /^skip$/i }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /help the study/i })).not.toBeInTheDocument();
    });
    expect(fetchMock.mock.calls.filter((call) =>
      String(call[0]).includes("/api/survey") && (call[1] as RequestInit | undefined)?.method === "POST",
    )).toHaveLength(0);
  });

  it("hides the real survey until the participant grade is saved", async () => {
    mockLiveGradeAndSurvey("P001", "retry");
    const user = userEvent.setup();
    render(<CallScreen homeHref="/" attemptToken="attempt-token" />);
    await completeLockedInterview(user);
    await screen.findByTestId("interview-report");

    expect(screen.queryByRole("button", { name: /help the study/i })).not.toBeInTheDocument();
  });

  it("shows Burmese feedback on the Skip interview sample after switching to MM", async () => {
    mockLiveGradeAndSurvey("P001");

    const user = userEvent.setup();
    render(<CallScreen homeHref="/" />);

    await user.click(screen.getByRole("button", { name: /skip interview/i }));
    await waitFor(() => {
      expect(screen.getByTestId("interview-report")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "မြန်မာ" }));

    const critiques = within(screen.getByTestId("report-critiques"));
    expect(
      critiques.getByText(
        "ဂျပန်စကား၏ အဓိပ္ပာယ်ကို ပိုမိုရှင်းလင်းအောင် ပြောရန်။",
      ),
    ).toBeInTheDocument();
    expect(critiques.queryByText(/Use です\/ます/)).not.toBeInTheDocument();
    expect(screen.queryByTestId("report-burmese")).not.toBeInTheDocument();

    await user.click(
      within(screen.getByTestId("report-question-nav")).getByRole("button", {
        name: /q2/i,
      }),
    );
    expect(
      critiques.getByText(
        "ပိုမိုကြွယ်ဝသော အဖြေလိုချင်လျှင် အကြောင်းရင်း၊ နေရာ သို့မဟုတ် နောက်တစ်ဆင့်ကဲ့သို့ အတိအကျ အချက်အလက် တစ်ခုနှစ်ခု ထည့်ပြောပါ။",
      ),
    ).toBeInTheDocument();
    expect(
      critiques.queryByText(
        /You named this school, Akihabara, and IT career guidance/,
      ),
    ).not.toBeInTheDocument();
  });

});
