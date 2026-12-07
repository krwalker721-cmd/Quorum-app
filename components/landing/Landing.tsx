import Link from "next/link";
import LogoMark from "@/components/LogoMark";
import LegalLinks from "@/components/LegalLinks";
import GrowthStat from "@/components/landing/GrowthStat";
import CohortRing from "@/components/landing/CohortRing";
import CollabWeave from "@/components/landing/CollabWeave";
import BuildathonArena from "@/components/landing/BuildathonArena";
import BoardPreview from "@/components/landing/BoardPreview";
import ProductGlyph, { type GlyphName } from "@/components/landing/ProductGlyph";
import Reveal from "@/components/landing/Reveal";
import { FAQ_ITEMS, PRODUCT_BLOCKS } from "@/lib/marketing-copy";
import { FOUNDING_SEATS, PRICING, TRIAL_DAYS } from "@/lib/pricing";
import { foundingSeatsRemaining } from "@/lib/plans";
import { getLandingRelayData } from "@/lib/landingRelayData";
import CountdownRelay from "@/components/landing/CountdownRelay";
import s from "./landing.module.css";

// The public front door: what signed-out visitors see at "/". Signed-in
// members never see it; app/page.tsx routes them on as before.
//
// Server-rendered. The only client pieces are the scroll reveals and the
// growth-stat animation, both of which render finished without JavaScript;
// the FAQ uses native <details>. Motion lives in landing.module.css and stops
// under prefers-reduced-motion.

const PAGE_BG = "#0b0e13";
const SOLID_BUTTON = "linear-gradient(135deg, rgba(245,158,11,.95), rgba(245,158,11,.75))";
const BUTTON_GLOW =
  "0 0 0 1px rgba(245,158,11,.45), 0 10px 30px -10px rgba(245,158,11,.6), inset 0 1px 0 rgba(255,255,255,.25)";

// The three-part promise from the retired onboarding's manifesto chapter,
// each with the mark of the part of Quorum that keeps it.
const PROMISE: { title: string; desc: string; glyph: GlyphName }[] = [
  {
    title: "Find your people",
    desc: "Twelve founders in one private room, the same people every week.",
    glyph: "cohort",
  },
  {
    title: "Get real advice",
    desc: "Bring what's stuck and get honest answers, not applause.",
    glyph: "pulse",
  },
  {
    title: "Build together",
    desc: "Find the people to build it with on the collab board.",
    glyph: "collab",
  },
];

// What founders bring to a cohort. Topics only: no invented people or results.
const TOPICS = [
  "pricing",
  "your first hire",
  "fundraising",
  "churn",
  "co-founder conflict",
  "go-to-market",
  "burnout",
  "your first ten customers",
  "raise or bootstrap",
  "product-market fit",
  "runway",
  "saying no",
];

const STEPS = [
  {
    title: "Apply",
    desc: "Tell us what you're building. Quorum admits founders in groups of twelve, so every cohort starts together.",
  },
  {
    title: "Join your cohort",
    desc: "Twelve founders, one private room. The same people every week, so trust has time to build.",
  },
  {
    title: "Show up weekly",
    desc: "Check in on what you shipped, what's stuck, and what's next. Your cohort holds you to it.",
  },
];

// What the collab board actually does, in its own words: post a project and
// pick who joins, ask for help, and a room per project. Nothing here that the
// board doesn't do.
const BUILD = [
  {
    title: "Post what you're building",
    desc: "Say what it is and who you're looking for — a co-thinker, technical, design, sales, or an advisor. Founders ask to join, and you choose who's in.",
  },
  {
    title: "Ask for what you need",
    desc: "A quick ask or a real one. Someone here has already solved it, and the skills index shows you who to ask.",
  },
  {
    title: "Every project gets a room",
    desc: "A private thread, the docs and links the work runs on, and decisions the team votes on — so what you build together has somewhere to live.",
  },
];

// The Buildathon, in the same words the app uses (lib/hackathons/defaults.ts):
// a business idea made real in 48 hours, and the people you build it with
// (friends, a cofounder, founders you meet), judged by the builders themselves.
const BUILDATHON = [
  {
    title: "A real business idea",
    desc: "Not a toy or a side project. Take an idea to a working MVP, or prove it with something real: a prototype, a landing page with sign-ups, conversations with customers.",
  },
  {
    title: "The people you build it with",
    desc: "Bring your cofounder or your closest friends, or join the pool and get matched with founders from other cohorts. Forty-eight hours of building together tells you more about someone than a year of coffees.",
  },
  {
    title: "Judged by the builders",
    desc: "No panel. After the deadline everyone reviews a few other projects, the awards work themselves out, and every team gets honest feedback.",
  },
];

const BUILDATHON_STEPS = [
  { when: "Up to a week before", title: "Sign up", desc: "With your own team, or into the random pool." },
  { when: "An hour before kickoff", title: "Teams lock", desc: "Anyone in the pool is matched into a team of 2–4." },
  { when: "48 hours", title: "Build", desc: "The theme drops. Every team works in a private room, sealed." },
  { when: "2 hours", title: "Review", desc: "Everyone who built rates about six other projects." },
  { when: "The reveal", title: "Awards", desc: "Every project unseals at once, each with a public page." },
];

const BUILDATHON_AWARDS = ["Community pick", "Most shipped", "Most likely to become real", "Crowd favourite"];

// The mark for each block in "inside quorum". Keyed off the shared copy's
// titles so lib/marketing-copy.ts (which /pricing also reads) stays untouched.
const BLOCK_GLYPH: Record<string, GlyphName> = {
  "Your Cohort": "cohort",
  "The Pulse Feed": "pulse",
  "The Collab Board": "collab",
  "The Vault": "vault",
};

const LANDING_FAQ = new Set([
  "Why isn't there a free plan?",
  "What happens when my trial ends?",
  "How do referrals work?",
  "Can I cancel anytime?",
]);

function Kicker({ children }: { children: React.ReactNode }) {
  return (
    <p className="font-mono uppercase text-[0.65rem] tracking-[0.16em] text-amber mb-5">{children}</p>
  );
}

function SectionHeading({ kicker, title }: { kicker: string; title: string }) {
  return (
    <div className="text-center">
      <Kicker>{kicker}</Kicker>
      <h2
        className={`font-sans text-3xl sm:text-5xl font-semibold tracking-[-0.03em] leading-[1.1] max-w-3xl mx-auto ${s.gradientText} ${s.balance}`}
      >
        {title}
      </h2>
    </div>
  );
}

function PrimaryCta({ label, small = false }: { label: string; small?: boolean }) {
  return (
    <Link
      href="/signup"
      className={`inline-block rounded-lg font-medium transition-[filter,transform] hover:brightness-110 active:translate-y-px ${
        small ? "px-3.5 py-1.5 text-xs" : "px-5 py-3 text-sm"
      }`}
      style={{ background: SOLID_BUTTON, color: "#1a1204", boxShadow: BUTTON_GLOW }}
    >
      {label} →
    </Link>
  );
}

function SeatBadge({ remaining }: { remaining: number }) {
  return (
    <div className="inline-flex items-center gap-2.5 rounded-full border border-white/10 bg-white/[0.03] px-3.5 py-1.5 font-mono text-[0.7rem] text-text-secondary backdrop-blur">
      <span className={`relative inline-block h-1.5 w-1.5 rounded-full bg-green ${s.pulseDot}`} aria-hidden />
      {remaining > 0
        ? `${remaining} of ${FOUNDING_SEATS} founding seats left · $${PRICING.founding.monthly}/mo for life`
        : `founding seats are gone · membership is $${PRICING.member.monthly}/mo`}
    </div>
  );
}

export default async function Landing({ waitlistOn }: { waitlistOn: boolean }) {
  const [remaining, relay] = await Promise.all([
    foundingSeatsRemaining(),
    // Shared across visitors for 30 s; the relay then re-checks every 30 s.
    getLandingRelayData(),
  ]);
  const renderedAt = Date.now();
  const ctaLabel = waitlistOn ? "Request an invite" : "Start your free trial";
  const faq = FAQ_ITEMS.filter((f) => LANDING_FAQ.has(f.q));

  return (
    <div className="min-h-screen" style={{ background: PAGE_BG }}>
      {/* Pinned, see-through header. */}
      <header
        className="sticky top-0 z-40 border-b border-white/[0.06] backdrop-blur-md"
        style={{ background: "rgba(11,14,19,.72)" }}
      >
        <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between">
          <Link href="/" className="flex items-center gap-2.5">
            <LogoMark size={24} />
            <span className="font-mono lowercase text-text-primary text-sm tracking-wide">quorum</span>
          </Link>
          <nav className="flex items-center gap-5">
            <Link href="/pricing" className="font-mono lowercase text-xs text-text-secondary hover:text-text-primary transition-colors">
              pricing
            </Link>
            <Link href="/login" className="font-mono lowercase text-xs text-text-secondary hover:text-text-primary transition-colors">
              log in
            </Link>
            <span className="hidden sm:inline-block">
              <PrimaryCta label={ctaLabel} small />
            </span>
          </nav>
        </div>
      </header>

      {/* Hero: full-width, glow and fading grid behind it. */}
      <section className="relative overflow-hidden">
        <div aria-hidden className={s.aurora} />
        <div aria-hidden className={s.gridFade} />
        <div className="relative max-w-6xl mx-auto px-6 pt-16 pb-20 sm:pt-24 sm:pb-28 grid gap-14 lg:grid-cols-[1.3fr_1fr] lg:items-center">
          <div>
            <CountdownRelay initial={relay} renderedAt={renderedAt} waitlistOn={waitlistOn} />
            <SeatBadge remaining={remaining} />
            <h1 className="mt-7 font-sans text-5xl sm:text-7xl font-semibold leading-[1.02] tracking-[-0.035em]">
              <span className={s.gradientText}>The </span>
              <span className={s.amberText}>honest</span>
              <span className={s.gradientText}> version of LinkedIn.</span>
            </h1>
            <p className="mt-7 text-lg sm:text-xl text-text-secondary max-w-xl leading-relaxed">
              A private network of founders sharing real decisions, wins, and blockers. A cohort of
              twelve you meet every week, and a board where you find the people to build with.
            </p>
            <p className="mt-3 text-sm text-text-muted max-w-xl leading-relaxed">
              For founders at any stage, built especially for the early years, when the right room
              matters most.
            </p>
            <div className="mt-9 flex flex-wrap items-center gap-3">
              <PrimaryCta label={ctaLabel} />
              <Link
                href="/pricing"
                className="inline-block rounded-lg px-5 py-3 text-sm text-text-primary border border-white/10 bg-white/[0.03] hover:bg-white/[0.07] transition-colors"
              >
                See pricing
              </Link>
            </div>
          </div>
          <div className="flex justify-center lg:justify-end">
            <CohortRing />
          </div>
        </div>
      </section>

      {/* The topic strip. */}
      <section aria-label="Topics founders bring to a cohort" className="border-y border-white/[0.06] py-7">
        <p className="text-center font-mono uppercase text-[0.65rem] tracking-[0.16em] text-text-muted mb-5">
          {"// bring the hard questions"}
        </p>
        <div className={s.marquee}>
          <div className={s.marqueeTrack}>
            {[...TOPICS, ...TOPICS].map((t, i) => (
              <span
                key={i}
                aria-hidden={i >= TOPICS.length || undefined}
                className="mr-3 rounded-full border border-white/10 bg-white/[0.03] px-4 py-1.5 font-mono text-xs text-text-secondary whitespace-nowrap"
              >
                {t}
              </span>
            ))}
          </div>
        </div>
      </section>

      <main className="max-w-6xl mx-auto px-6 py-24 sm:py-32 space-y-28 sm:space-y-36">
        {/* Why Quorum, in one section: the claim, the proof, then what Quorum
            gives you. The stat is attributed to Vistage because it's their
            claim, about their CEO peer groups: no independent study behind a
            founder-wide number was found (LAUNCH.md, Phase 4). */}
        <section>
          <Reveal>
            <SectionHeading
              kicker="// why quorum"
              title="Founders who stop figuring it out alone grow faster."
            />
          </Reveal>
          <Reveal className="mt-12 block">
            <GrowthStat
              footer={
                <ul
                  className="grid sm:grid-cols-3 border-t sm:divide-x divide-y sm:divide-y-0"
                  style={{
                    borderColor: "rgba(245,158,11,.18)",
                    background: "rgba(11,14,19,.35)",
                  }}
                >
                  {PROMISE.map((p) => (
                    <li
                      key={p.title}
                      className="flex items-start gap-4 px-8 py-7 sm:px-9 sm:py-8"
                      style={{ borderColor: "rgba(245,158,11,.12)" }}
                    >
                      <span className="shrink-0 -mt-1.5 -ml-1.5">
                        <ProductGlyph name={p.glyph} />
                      </span>
                      <span>
                        <span className="block text-text-primary font-medium">{p.title}</span>
                        <span className="mt-1.5 block text-sm text-text-secondary leading-relaxed">
                          {p.desc}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              }
            />
          </Reveal>
        </section>

        {/* How it works */}
        <section>
          <Reveal>
            <SectionHeading kicker="// how it works" title="Twelve founders. One room. Every week." />
          </Reveal>
          <div className="mt-14 grid gap-4 sm:grid-cols-3">
            {STEPS.map((st, i) => (
              <Reveal key={st.title} delay={i * 120} className="h-full">
                <div className={`${s.card} p-7 h-full`}>
                  <p className="font-mono text-xs text-amber mb-5">{String(i + 1).padStart(2, "0")}</p>
                  <h3 className="text-text-primary font-medium text-lg mb-2">{st.title}</h3>
                  <p className="text-sm text-text-secondary leading-relaxed">{st.desc}</p>
                </div>
              </Reveal>
            ))}
          </div>
        </section>

        {/* Build together: the collab board, the other half of the product. */}
        <section>
          <Reveal>
            <SectionHeading
              kicker="// build together"
              title="Find the people who’ll build it with you."
            />
          </Reveal>
          <div className="mt-12 grid gap-8 lg:gap-16 lg:grid-cols-[1fr_1.15fr] lg:items-center">
            <Reveal className="flex justify-center">
              <CollabWeave />
            </Reveal>
            <div>
              <p className="text-lg text-text-secondary leading-relaxed max-w-xl">
                Your cohort is who you think out loud with. The collab board is where the thinking
                turns into something real — projects looking for builders, founders asking for help,
                and an index of who can actually do what.
              </p>
              <ul className="mt-9 space-y-6">
                {BUILD.map((b, i) => (
                  <Reveal key={b.title} delay={i * 120}>
                    <li className="flex gap-4">
                      <span
                        aria-hidden
                        className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ background: "#f59e0b", boxShadow: "0 0 0 4px rgba(245,158,11,.12)" }}
                      />
                      <div>
                        <h3 className="text-text-primary font-medium">{b.title}</h3>
                        <p className="mt-1.5 text-sm text-text-secondary leading-relaxed max-w-xl">
                          {b.desc}
                        </p>
                      </div>
                    </li>
                  </Reveal>
                ))}
              </ul>
              <p className="mt-9 text-sm text-text-muted">
                Open to every member from day one — it’s the same membership, not another product.
              </p>
            </div>
          </div>
          <Reveal className="mt-14 sm:mt-16 max-w-4xl mx-auto">
            <BoardPreview />
          </Reveal>
        </section>

        {/* The Buildathon: the network's recurring 48-hour build. */}
        <section>
          <Reveal>
            <SectionHeading
              kicker="// the buildathon"
              title="48 hours. A business idea. The people you build it with."
            />
          </Reveal>
          <div className="mt-12 grid gap-8 lg:gap-16 lg:grid-cols-[1.15fr_1fr] lg:items-center">
            <div className="order-2 lg:order-1">
              <p className="text-lg text-text-secondary leading-relaxed max-w-xl">
                At every Buildathon the whole network builds at once. Founders team up across cohorts, get
                a theme at kickoff, and have 48 hours to turn a business idea into something real. The
                project is the output; the people you build it with are the point.
              </p>
              <ul className="mt-9 space-y-6">
                {BUILDATHON.map((b, i) => (
                  <Reveal key={b.title} delay={i * 120}>
                    <li className="flex gap-4">
                      <span
                        aria-hidden
                        className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ background: "#f59e0b", boxShadow: "0 0 0 4px rgba(245,158,11,.12)" }}
                      />
                      <div>
                        <h3 className="text-text-primary font-medium">{b.title}</h3>
                        <p className="mt-1.5 text-sm text-text-secondary leading-relaxed max-w-xl">{b.desc}</p>
                      </div>
                    </li>
                  </Reveal>
                ))}
              </ul>
            </div>
            <Reveal className="order-1 lg:order-2 flex justify-center">
              <BuildathonArena />
            </Reveal>
          </div>

          <Reveal className="mt-14 sm:mt-16">
            <ol className={s.buildRun} aria-label="How a Buildathon runs">
              {BUILDATHON_STEPS.map((st, i) => (
                <li key={st.title} className={s.buildStep}>
                  <span className={s.buildDot} aria-hidden>
                    {String(i + 1).padStart(2, "0")}
                  </span>
                  <p className="font-mono text-[0.65rem] uppercase tracking-[0.12em] text-text-muted">{st.when}</p>
                  <h3 className="mt-1.5 text-text-primary font-medium">{st.title}</h3>
                  <p className="mt-1 text-sm text-text-secondary leading-relaxed">{st.desc}</p>
                </li>
              ))}
            </ol>
          </Reveal>

          <Reveal className="mt-10 text-center">
            <ul className="flex flex-wrap justify-center gap-2.5" aria-label="The awards">
              {BUILDATHON_AWARDS.map((a) => (
                <li
                  key={a}
                  className="rounded-full border px-4 py-1.5 text-sm"
                  style={{ borderColor: "rgba(245,158,11,.32)", background: "rgba(245,158,11,.06)", color: "#f8c56a" }}
                >
                  ★ {a}
                </li>
              ))}
            </ul>
            <p className="mt-6 text-sm text-text-muted">
              Included in every membership. When the next one is announced, its countdown is at the top of this page.
            </p>
          </Reveal>
        </section>

        {/* Inside Quorum */}
        <section>
          <Reveal>
            <SectionHeading kicker="// inside quorum" title="Everything happens in one place." />
          </Reveal>
          <div className="mt-14 grid gap-4 sm:grid-cols-2">
            {PRODUCT_BLOCKS.map((b, i) => (
              <Reveal key={b.title} delay={(i % 2) * 120} className="h-full">
                <div className={`${s.card} p-7 h-full`}>
                  {BLOCK_GLYPH[b.title] && (
                    <div className="mb-5">
                      <ProductGlyph name={BLOCK_GLYPH[b.title]} />
                    </div>
                  )}
                  <h3 className="text-text-primary font-medium text-lg mb-2">{b.title}</h3>
                  <p className="text-sm text-text-secondary leading-relaxed">{b.desc}</p>
                </div>
              </Reveal>
            ))}
          </div>
        </section>

        {/* Pricing */}
        <section>
          <Reveal>
            <SectionHeading kicker="// pricing" title="Simple, honest pricing." />
          </Reveal>
          <div className={`mt-14 grid gap-4 max-w-4xl mx-auto ${remaining > 0 ? "sm:grid-cols-2" : ""}`}>
            {remaining > 0 && (
              <Reveal className="h-full">
                <div className={`${s.card} ${s.cardFeatured} p-8 h-full`}>
                  <p className="font-mono lowercase text-xs text-amber mb-4">founding rate</p>
                  <p className="text-text-primary">
                    <span className="text-5xl font-semibold tracking-tight">${PRICING.founding.monthly}</span>
                    <span className="text-text-secondary">/month</span>
                  </p>
                  <p className="mt-4 text-sm text-text-secondary leading-relaxed">
                    Locked for life for the first {FOUNDING_SEATS} members.{" "}
                    <span className="text-text-primary">{remaining} left.</span>
                  </p>
                </div>
              </Reveal>
            )}
            <Reveal delay={120} className="h-full">
              <div className={`${s.card} p-8 h-full`}>
                <p className="font-mono lowercase text-xs text-text-secondary mb-4">membership</p>
                <p className="text-text-primary">
                  <span className="text-5xl font-semibold tracking-tight">${PRICING.member.monthly}</span>
                  <span className="text-text-secondary">/month</span>
                </p>
                <p className="mt-4 text-sm text-text-secondary leading-relaxed">
                  Or ${PRICING.member.annual}/year, two months free.
                </p>
              </div>
            </Reveal>
          </div>
          <p className="mt-7 text-center text-sm text-text-secondary leading-relaxed">
            Every membership starts with a {TRIAL_DAYS.standard}-day free trial ({TRIAL_DAYS.referred}{" "}
            days if a member refers you). No card needed to start.{" "}
            <Link href="/pricing" className="text-amber hover:underline">
              Full pricing →
            </Link>
          </p>
        </section>

        {/* FAQ */}
        <section>
          <Reveal>
            <SectionHeading kicker="// questions" title="Questions, answered." />
          </Reveal>
          <div className="mt-14 space-y-3 max-w-3xl mx-auto">
            {faq.map((f) => (
              <details
                key={f.q}
                className="group rounded-xl border border-white/[0.07] bg-white/[0.02] px-6 py-5 transition-colors open:border-white/[0.12] hover:border-white/[0.12]"
              >
                <summary className="cursor-pointer list-none flex items-center justify-between gap-4 text-text-primary font-medium">
                  {f.q}
                  <span
                    className="font-mono text-text-muted transition-transform duration-200 group-open:rotate-45"
                    aria-hidden
                  >
                    +
                  </span>
                </summary>
                <p className="mt-3 text-sm text-text-secondary leading-relaxed">{f.a}</p>
              </details>
            ))}
          </div>
        </section>

        {/* Closing call to action */}
        <Reveal>
          <section
            className="relative overflow-hidden rounded-2xl border border-white/[0.07] px-8 py-20 sm:py-24 text-center"
            style={{ background: "linear-gradient(180deg, rgba(255,255,255,.03), rgba(255,255,255,0))" }}
          >
            <div aria-hidden className={s.aurora} style={{ opacity: 0.75 }} />
            <div className="relative">
              <Kicker>{"// the next cohort"}</Kicker>
              <h2
                className={`font-sans text-3xl sm:text-5xl font-semibold tracking-[-0.03em] leading-[1.1] ${s.gradientText} ${s.balance}`}
              >
                Every cohort is twelve seats. Take one.
              </h2>
              <p className="mt-4 text-text-secondary">
                A room of founders who&rsquo;ve already been where you&rsquo;re going &mdash; and the people
                to build the next thing with.
              </p>
              <div className="mt-9">
                <PrimaryCta label={ctaLabel} />
              </div>
              <p className="mt-6 font-mono lowercase text-xs text-text-muted">
                already a member?{" "}
                <Link href="/login" className="text-amber hover:underline">
                  log in
                </Link>
              </p>
            </div>
          </section>
        </Reveal>
      </main>

      <footer className="border-t border-white/[0.06] py-10">
        <LegalLinks />
        <p className="font-mono lowercase text-[0.65rem] text-text-faint text-center mt-3">
          quorum · a private network for founders
        </p>
      </footer>
    </div>
  );
}
