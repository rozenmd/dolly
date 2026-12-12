import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { CheckCircleIcon, PencilIcon } from "@heroicons/react/16/solid";
import type { RailMark, RailOutcome } from "../lib/turn-rail";
import { ago } from "../lib/time";

const MIN_MARKS = 2;

const RAIL_EDGE = 15;
const RAIL_W = 22;

const TICK_MAX_W = 20;
const TICK_MAX_H = 3;
const TICK_REST_W = 8;
const TICK_REST_H = 2;
const TICK_REST_INK = 0.22;

const TICK_CURRENT_W = 12;
const TICK_HERE_INK = 0.5;

const LENS = [1, 0.62, 0.38, 0.22, 0.1];

const STAGGER_MS = 14;
const STAGGER_MAX = 6;

const PITCH = 10;

const STACK_PAD = 10;

const RAIL_MARGIN = 32;

const TOP_GAP = 20;

const STICK_SLACK = 90;

const SETTLE_FRAMES = 8;

const OPEN_DELAY = 220;
const CLOSE_DELAY = 140;

const CARD_EDGE = 8;

function OutcomeIcon({ kind }: { kind: RailOutcome["kind"] }) {
  if (kind === "pr")
    return (
      <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z" />
      </svg>
    );

  return kind === "commit" ? <CheckCircleIcon /> : <PencilIcon />;
}

export function TurnRail({
  marks,
  containerRef,
  leaveLatest,
  seeking,
  onSeek,
  now,
}: {
  marks: readonly RailMark[];
                                             
  containerRef: RefObject<HTMLDivElement | null>;
                                                                  
  leaveLatest: () => void;
                                                                                                 
  seeking?: string;
                                                                                                          
  onSeek: (id: string | undefined) => void;
  now: number;
}) {
  const rail = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
                                                                       
  const [active, setActive] = useState(0);
                                   
  const [current, setCurrent] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
                                                                  
  const [entering, setEntering] = useState(false);
  const [height, setHeight] = useState(0);
  const [scrollable, setScrollable] = useState(false);
  const [cardTop, setCardTop] = useState(0);
  const timer = useRef<number>(undefined);

  const count = marks.length;
  const enabled = count >= MIN_MARKS;
  const hot = hovered || keyboard || open;

  const latest = useRef(marks);

  useEffect(() => {
    latest.current = marks;
  });

  useEffect(() => () => window.clearTimeout(timer.current), []);

  useEffect(() => {
    if (!entering) return;

    const done = window.setTimeout(() => setEntering(false), STAGGER_MAX * STAGGER_MS + 60);

    return () => window.clearTimeout(done);
  }, [entering]);

  function measure() {
    const element = containerRef.current;

    if (!element) return;
    setHeight(element.clientHeight);
    setScrollable(element.scrollHeight > element.clientHeight + STICK_SLACK);
  }

  useEffect(measure);

  useEffect(() => {
    const element = containerRef.current;

    if (!element || !enabled) return;

    const observer = new ResizeObserver(measure);
    observer.observe(element);

    return () => observer.disconnect();
  }, [containerRef, enabled]);

  const available = Math.max(0, height - RAIL_MARGIN * 2);
  const pitch = count > 1 ? Math.min(PITCH, available / (count - 1)) : 0;
  const tickY = (index: number) => STACK_PAD + index * pitch;
  const boxH = pitch * Math.max(0, count - 1) + STACK_PAD * 2;

  function indexAt(clientY: number) {
    const element = rail.current;

    if (!element || pitch <= 0) return 0;

    const y = clientY - element.getBoundingClientRect().top - STACK_PAD;

    return Math.max(0, Math.min(count - 1, Math.round(y / pitch)));
  }

  useEffect(() => {
    const element = containerRef.current;

    if (!element || !enabled) return;

    function track() {
      if (!element) return;

      const order = new Map(latest.current.map((mark, index) => [mark.id, index]));
      const edge = element.getBoundingClientRect().top + TOP_GAP + 4;
      let index = 0;

      for (const node of element.querySelectorAll<HTMLElement>("[data-turn]")) {
        if (node.getBoundingClientRect().top > edge) break;
        index = order.get(node.dataset.turn ?? "") ?? index;
      }

      const end = element.scrollHeight - element.clientHeight - element.scrollTop <= 2;
      setCurrent(end ? latest.current.length - 1 : index);
    }

    let pending: number | undefined;

    const onScroll = () => {
      if (pending !== undefined) return;

      pending = window.setTimeout(() => {
        pending = undefined;
        track();
      }, 100);
    };

    track();
    element.addEventListener("scroll", onScroll, { passive: true });

    return () => {
      element.removeEventListener("scroll", onScroll);
      window.clearTimeout(pending);
    };
  }, [containerRef, enabled, count]);

  function turnNode(id: string) {
    return containerRef.current?.querySelector<HTMLElement>(`[data-turn="${CSS.escape(id)}"]`);
  }

  function jump(index: number) {
    const mark = latest.current[index];

    if (!mark) return;
                                                                                                      
    leaveLatest();

    if (!turnNode(mark.id)) {
      onSeek(mark.id);

      return;
    }

    onSeek(undefined);
    land(mark.id);
  }

  function land(id: string) {
    const element = containerRef.current;

    if (!element) return;

    const settle = () => {
      const target = turnNode(id);

      if (!target) return true;

      const delta =
        target.getBoundingClientRect().top - element.getBoundingClientRect().top - TOP_GAP;

      if (Math.abs(delta) <= 2) return true;
      element.scrollTop += delta;

      return false;
    };

    let frames = 0;
    let settled = 0;

    const correct = () => {
      settled = settle() ? settled + 1 : 0;
      frames += 1;

      if (settled < 2 && frames < SETTLE_FRAMES) requestAnimationFrame(correct);
    };

    correct();
  }

  useEffect(() => {
    if (seeking === undefined || !turnNode(seeking)) return;

    onSeek(undefined);
    leaveLatest();
    land(seeking);
  });

  function show(next: boolean, delay: number) {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(next), delay);
  }

  function onKeyDown(event: KeyboardEvent) {
    const step = (to: number) => {
      event.preventDefault();
      window.clearTimeout(timer.current);
      setOpen(true);
      setActive(Math.max(0, Math.min(count - 1, to)));
    };

    if (event.key === "ArrowDown" || event.key === "ArrowRight") step(active + 1);
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") step(active - 1);
    else if (event.key === "Home") step(0);
    else if (event.key === "End") step(count - 1);
    else if (event.key === "Escape") setOpen(false);
    else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      jump(active);
    }
  }

  const visible = enabled && scrollable && height > 0;
  const shown = marks[Math.min(active, count - 1)];

  useLayoutEffect(() => {
    const box = card.current;

    if (!box || !open) return;

    const centre = (height - boxH) / 2 + tickY(active);
    const highest = height - box.offsetHeight - CARD_EDGE;
    setCardTop(Math.max(CARD_EDGE, Math.min(centre - box.offsetHeight / 2, highest)));
  });

  if (!visible) return null;

  return (
    <>
      <button
        ref={rail}
        type="button"
        className="turn-rail"
        aria-label="Jump to a message"
        aria-busy={seeking !== undefined || undefined}
        style={{ left: RAIL_EDGE, width: RAIL_W, height: boxH }}
        onPointerEnter={(event) => {
          if (event.pointerType === "touch") return;
                                                                                                         
          setActive(indexAt(event.clientY));
          setHovered(true);
          setEntering(true);
          show(true, OPEN_DELAY);
        }}
        onPointerMove={(event) => {
          if (event.pointerType !== "touch") setActive(indexAt(event.clientY));
        }}
        onPointerLeave={() => {
          setHovered(false);
          show(false, CLOSE_DELAY);
        }}
        onFocus={(event) => {
                                                                                           
          if (!event.currentTarget.matches(":focus-visible")) return;
          setActive(current);
          setKeyboard(true);
          setEntering(true);
        }}
        onBlur={() => {
          if (keyboard) setOpen(false);
          setKeyboard(false);
        }}
        onKeyDown={onKeyDown}
        onClick={(event) => {
                                                                                         
          if (event.detail === 0) return;
          jump(indexAt(event.clientY));
        }}
      >
        {marks.map((mark, index) => {

          const lift = hot ? (LENS[Math.abs(index - active)] ?? 0) : 0;
          const here = index === current;

          const width = Math.max(
            here ? TICK_CURRENT_W : TICK_REST_W,
            TICK_REST_W + (TICK_MAX_W - TICK_REST_W) * lift,
          );

          const tall = Math.max(
            here ? TICK_MAX_H : TICK_REST_H,
            TICK_REST_H + (TICK_MAX_H - TICK_REST_H) * lift,
          );

          return (
            <span
              key={mark.id}
              aria-hidden="true"
              className="turn-tick"
              data-current={here || undefined}
              data-seeking={mark.id === seeking || undefined}
              style={{
                top: tickY(index) - TICK_MAX_H / 2,
                width: TICK_MAX_W,
                height: TICK_MAX_H,
                transform: `scale(${width / TICK_MAX_W}, ${tall / TICK_MAX_H})`,

                opacity: Math.max(
                  here ? (hot ? TICK_HERE_INK : 1) : TICK_REST_INK,
                  TICK_REST_INK + (1 - TICK_REST_INK) * lift,
                ),
                transitionDelay: entering
                  ? `${Math.min(Math.abs(index - active), STAGGER_MAX) * STAGGER_MS}ms`
                  : "0ms",
              }}
            />
          );
        })}
        {keyboard && shown && (
          <span aria-live="polite" className="sr-only">
            {`Message ${active + 1} of ${count}: ${shown.preview}`}
          </span>
        )}
      </button>
      {open && shown && (
        <div
          ref={card}
          className="turn-preview"
          style={{ top: cardTop, left: RAIL_EDGE + RAIL_W + 10 }}
          aria-hidden="true"
        >
          <p className="turn-preview-title">{shown.preview}</p>
          {shown.reply && <p className="turn-preview-reply">{shown.reply}</p>}
          <div className="turn-preview-meta">
            {shown.outcome && (
              <span className="turn-preview-outcome">
                <OutcomeIcon kind={shown.outcome.kind} />
                <span>{shown.outcome.label}</span>
              </span>
            )}
            {shown.at !== undefined && <time>You · {ago(shown.at, now)} ago</time>}
          </div>
        </div>
      )}
    </>
  );
}
