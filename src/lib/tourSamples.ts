/**
 * The tour's ready-made notebooks, one per answer to "What will you use
 * BrewLM for?". Each comes with sources, a chat whose answer cites them, and
 * Studio outputs, so the whole tour works before any AI is set up.
 *
 * Everything here was written for BrewLM. The research and work notebooks are
 * invented examples and say so in their sources.
 *
 * Citations use the form chat replies do, "(Source: <title>)", so they become
 * clickable; the sentence before each one echoes the source's own words, which
 * is how the viewer finds the passage to highlight (citeMatch.ts).
 */
import { addArtifact, addMessage, addSource, createChat, createNotebook, setNotebookColor } from "./db";
import type { ArtifactKind, Flashcard, QuizQuestion } from "./types";

export type TourGoal = "exam" | "research" | "work";

export interface TourSample {
  title: string;
  description: string;
  color: string;
  sources: { title: string; text: string }[];
  chat: { title: string; question: string; answer: string };
  /** Oldest first; the first one is the output the tour opens. */
  outputs: { kind: ArtifactKind; title: string; data: string }[];
  /** Questions the tour offers to ask for real once the AI is on. */
  questions: string[];
}

const deck = (cards: Flashcard[]) => JSON.stringify(cards);
const quiz = (questions: QuizQuestion[]) => JSON.stringify(questions);

const exam: TourSample = {
  title: "Sample: How memory works",
  description: "A ready-made notebook to explore. Delete it whenever you like.",
  color: "orange",
  sources: [
    {
      title: "How memory works",
      text: `# How memory works

## Three stages
Memory is usually described in three stages. Encoding is taking information in. Storage is keeping it over time. Retrieval is bringing it back to mind when you need it.

Forgetting can happen at any stage. If you were distracted during the lecture, the problem was encoding: the information never went in properly. If you know the answer but can't reach it during the exam, the problem is retrieval.

## Working memory is small
Working memory holds what you are thinking about right now. It can only hold a few items at once, which is why a long list read aloud is hard to repeat back. Grouping items into meaningful chunks helps: a phone number is easier to remember as three groups than as ten separate digits.

## Sleep and consolidation
New memories are fragile at first. Consolidation is the process that makes them more stable, and sleep plays an important part in it. Staying up all night to study takes away the sleep that helps you keep what you just learned.

## The forgetting curve
In the 1880s Hermann Ebbinghaus tested his own memory using lists of nonsense syllables. He found that forgetting is fastest soon after learning and then slows down. Reviewing the material before it fades makes the next round of forgetting slower.`,
    },
    {
      title: "Study habits that last",
      text: `# Study habits that last

## Test yourself
Pulling an answer out of your memory strengthens it more than reading the answer again. This is called the testing effect, or retrieval practice. Flashcards, practice questions and explaining a topic from memory all count.

Rereading feels productive because the page becomes familiar. But recognizing a sentence is not the same as being able to recall it in an exam.

## Space it out
Spreading study over several days beats the same number of hours in one sitting. This is called the spacing effect. A simple plan is to review new material after one day, again after about three days, and again after a week.

## Mix it up
Interleaving means mixing different types of problems in one session instead of finishing all of one type first. It feels harder, but it gives you practice at choosing the right method, which is what an exam asks of you.

## Cramming
Cramming can get you through tomorrow's test, but most of what you crammed fades quickly. If you will need the material again for a final exam, space it out instead.`,
    },
  ],
  chat: {
    title: "Why does rereading not work?",
    question: "I keep rereading my notes but I forget everything. What should I do instead?",
    answer: `Rereading feels useful because the page starts to look familiar, but recognizing a sentence is not the same as being able to recall it in an exam. (Source: Study habits that last)

Try these three changes:

1. **Test yourself.** Pulling an answer out of your memory strengthens it more than reading the answer again. (Source: Study habits that last)
2. **Space it out.** Review new material after one day, again after about three days, and again after a week. (Source: Study habits that last)
3. **Protect your sleep.** Staying up all night to study takes away the sleep that helps you keep what you just learned. (Source: How memory works)`,
  },
  outputs: [
    {
      kind: "flashcards",
      title: "Memory flashcards",
      data: deck([
        { front: "What are the three stages of memory?", back: "Encoding (taking information in), storage (keeping it) and retrieval (bringing it back).", source: "How memory works" },
        { front: "What is the testing effect?", back: "Pulling an answer out of memory strengthens it more than reading the answer again.", source: "Study habits that last" },
        { front: "What is the spacing effect?", back: "Study spread over several days beats the same number of hours in one sitting.", source: "Study habits that last" },
        { front: "What does the forgetting curve show?", back: "Forgetting is fastest soon after learning, then slows down.", source: "How memory works" },
        { front: "What is chunking?", back: "Grouping items into meaningful units so working memory can hold more.", source: "How memory works" },
        { front: "What is interleaving?", back: "Mixing different types of problems in one study session.", source: "Study habits that last" },
      ]),
    },
    {
      kind: "quiz",
      title: "Memory quiz",
      data: quiz([
        {
          question: "You know the answer but can't reach it during the exam. Which stage has failed?",
          options: ["Encoding", "Storage", "Retrieval", "Consolidation"],
          answerIndex: 2,
          explanation: "The information is there, but you can't bring it back to mind. That is retrieval.",
          source: "How memory works",
        },
        {
          question: "Which habit is an example of retrieval practice?",
          options: ["Highlighting a chapter", "Rereading your notes", "Explaining a topic from memory", "Copying out the slides"],
          answerIndex: 2,
          explanation: "Retrieval practice means pulling the answer out of your own memory.",
          source: "Study habits that last",
        },
        {
          question: "When is forgetting fastest?",
          options: ["Soon after learning", "After about a week", "After about a month", "It is the same all the way through"],
          answerIndex: 0,
          explanation: "Ebbinghaus found that forgetting is fastest at first and then slows down.",
          source: "How memory works",
        },
        {
          question: "Why does interleaving help in exams?",
          options: ["It takes less time", "It gives practice at choosing the right method", "It feels easier", "It replaces sleep"],
          answerIndex: 1,
          explanation: "Mixed problems make you decide which method fits, just as an exam does.",
          source: "Study habits that last",
        },
      ]),
    },
    {
      kind: "mindmap",
      title: "Memory mind map",
      data: `- How memory works
  - Stages
    - Encoding: Taking information in
    - Storage: Keeping it over time
    - Retrieval: Bringing it back to mind
  - Working memory
    - Small capacity: Holds only a few items at once
    - Chunking: Grouping items so they are easier to hold
  - Forgetting
    - Forgetting curve: Fastest at first, then slower
    - Sleep: Helps new memories become stable
  - Study habits
    - Test yourself: Recall beats rereading
    - Space it out: Several days beats one sitting
    - Mix it up: Practice choosing the right method`,
    },
  ],
  questions: ["Make me a one-week study plan from these notes", "Explain the forgetting curve in simple words", "Which study habit should I start with, and why?"],
};

const research: TourSample = {
  title: "Sample: Trees and city heat",
  description: "A ready-made notebook to explore, with made-up findings. Delete it whenever you like.",
  color: "green",
  sources: [
    {
      title: "Why cities get hot",
      text: `# Why cities get hot

Cities are often warmer than the countryside around them. This is called the urban heat island effect.

## Causes
Dark surfaces such as asphalt and roofing soak up sunlight during the day and release the heat slowly after sunset. Traffic, machines and air conditioning add heat of their own. Cities also tend to have fewer plants and less open soil.

## How trees help
Trees cool their surroundings in two ways. Their shade keeps the sun off the ground and buildings. Their leaves also release water vapor, which uses up heat as the water evaporates. This second process is called transpiration.

## Limits
A tree's cooling is mostly local. One street tree makes the sidewalk below it more comfortable, but it does little for a street without trees. Trees also need water and root space, and a dry tree cools less.`,
    },
    {
      title: "Field notes from two streets",
      text: `# Field notes from two streets

These notes are invented for this sample notebook. They are not from a real study.

## Method
Two streets of similar width were visited on five sunny afternoons between 2 and 3 pm. Maple Street has mature trees on both sides. Station Road has none. Air temperature was measured at head height in the shade of a tree or, on Station Road, beside a building.

## Results
Maple Street averaged 28.1 °C. Station Road averaged 30.4 °C. The gap was largest on the hottest day and almost disappeared on the one windy afternoon.

## Observations
People stopped to talk on Maple Street, while most people on Station Road walked straight through. Two of the trees near the car park had dry, curling leaves.

## Weaknesses
Five afternoons is a small sample. Only two streets were compared, and Station Road also has more traffic, which could explain part of the difference.`,
    },
  ],
  chat: {
    title: "Do the trees explain the difference?",
    question: "Can I say that trees made Maple Street cooler?",
    answer: `You can say the results point that way, but not that they prove it.

**What supports it:** Maple Street averaged 28.1 °C and Station Road averaged 30.4 °C. (Source: Field notes from two streets) There is also a clear reason to expect it: shade keeps the sun off the ground and buildings, and leaves release water vapor, which uses up heat as the water evaporates. (Source: Why cities get hot)

**What weakens it:** Only two streets were compared, and Station Road also has more traffic, which could explain part of the difference. (Source: Field notes from two streets)

A careful way to put it: "Maple Street was about 2 °C cooler, which is consistent with cooling from its trees."`,
  },
  outputs: [
    {
      kind: "report",
      title: "Briefing: Trees and city heat",
      data: `# Trees and city heat

*This briefing was made from the two sources in this sample notebook. The field results are invented.*

## In short
The street with mature trees was about 2 °C cooler than the street without them. That fits what we know about how trees cool their surroundings, but the comparison is too small to prove the cause.

## What the sources say

| | Maple Street | Station Road |
|---|---|---|
| Trees | Mature, both sides | None |
| Average temperature | 28.1 °C | 30.4 °C |
| Traffic | Lighter | Heavier |

- **Why cities heat up:** dark surfaces store heat, and traffic and machines add more.
- **How trees cool:** through shade, and by releasing water vapor.
- **Limits:** cooling is mostly local, and dry trees cool less.

## What to check next
1. Compare more streets, matched for traffic.
2. Measure on more days, including windy and cloudy ones.
3. Record how healthy and well watered the trees are.`,
    },
    {
      kind: "mindmap",
      title: "City heat mind map",
      data: `- Trees and city heat
  - Why cities heat up
    - Dark surfaces: Soak up sunlight, release heat after sunset
    - Extra heat: Traffic, machines and air conditioning
  - How trees cool
    - Shade: Keeps the sun off the ground and buildings
    - Transpiration: Water evaporating from leaves uses up heat
  - Field results
    - Maple Street: 28.1 °C with trees
    - Station Road: 30.4 °C without trees
  - Weak points
    - Small sample: Five afternoons, two streets
    - Traffic: Heavier on Station Road`,
    },
    {
      kind: "flashcards",
      title: "Key terms",
      data: deck([
        { front: "What is the urban heat island effect?", back: "Cities are often warmer than the countryside around them.", source: "Why cities get hot" },
        { front: "In what two ways do trees cool their surroundings?", back: "Shade, and releasing water vapor (transpiration).", source: "Why cities get hot" },
        { front: "What else could explain the gap between the two streets?", back: "Station Road has more traffic.", source: "Field notes from two streets" },
      ]),
    },
  ],
  questions: ["What are the biggest weaknesses in this study?", "Where do my two sources agree?", "Draft a short introduction for a paper on this"],
};

const work: TourSample = {
  title: "Sample: Opening a café",
  description: "A ready-made notebook about an invented café. Delete it whenever you like.",
  color: "blue",
  sources: [
    {
      title: "Opening plan meeting",
      text: `# Opening plan meeting

The café in these notes is invented for this sample notebook.

## Decisions
The café will open on Monday, March 1. Opening hours will be 7 am to 4 pm on weekdays and 8 am to 3 pm on Saturdays. The café will stay closed on Sundays for the first three months.

## Open questions
The team has not decided whether to take online orders from the first day. Priya is worried that online orders will slow down the queue during the morning rush. Tom thinks they will bring in office customers.

## Actions
- Priya will confirm the delivery date of the espresso machine by February 6.
- Tom will finish the menu and prices by February 13.
- Sam will hire two part-time baristas by February 20.

## Risks
The espresso machine is the biggest risk. If it arrives after February 20, there won't be enough time to train the new baristas before opening.`,
    },
    {
      title: "Neighbor survey",
      text: `# Neighbor survey

This survey is invented for this sample notebook. It imagines answers from 120 people who live or work nearby.

## When they would visit
Most people, 68 of 120, said they would come before 9 am on a weekday. Another 31 chose lunchtime, and 21 chose the afternoon.

## What matters most
Speed came first: 54 people said a short wait matters more than anything else. Good coffee came second with 41, and a place to sit came third with 25.

## Comments
- "I have ten minutes before my train. If there's a long queue, I'll skip it."
- "Please have something without dairy."
- "I'd order ahead on my phone if I could."`,
    },
  ],
  chat: {
    title: "Should we take online orders?",
    question: "Should we offer online orders from the first day?",
    answer: `The sources point both ways, so a small trial looks safest.

**For:** Speed came first in the survey, where 54 people said a short wait matters more than anything else. (Source: Neighbor survey)

**Against:** Priya is worried that online orders will slow down the queue during the morning rush. (Source: Opening plan meeting) That is also your busiest time, since 68 of 120 said they would come before 9 am on a weekday. (Source: Neighbor survey)

**A middle way:** open without online orders, then try them after 9 am once the new baristas have settled in.`,
  },
  outputs: [
    {
      kind: "report",
      title: "Briefing: Café opening",
      data: `# Café opening: one-page briefing

*This briefing was made from the two sources in this sample notebook. The café is invented.*

## In short
The café opens on **Monday, March 1**. The espresso machine's delivery is the biggest risk, and the morning rush will decide whether neighbors come back.

## Who does what

| Person | Task | By |
|---|---|---|
| Priya | Confirm the espresso machine's delivery date | February 6 |
| Tom | Finish the menu and prices | February 13 |
| Sam | Hire two part-time baristas | February 20 |

## What neighbors want
- **Early visits:** 68 of 120 people would come before 9 am on a weekday.
- **Speed:** 54 people put a short wait first.
- **Choice:** some asked for options without dairy.

## Still to decide
Whether to take online orders from the first day.`,
    },
    {
      kind: "mindmap",
      title: "Opening plan mind map",
      data: `- Opening a café
  - Dates
    - Opening day: Monday, March 1
    - Menu ready: February 13
    - Baristas hired: February 20
  - Customers
    - Busiest time: Before 9 am on weekdays
    - Top wish: A short wait
  - Risks
    - Espresso machine: Must arrive by February 20
    - Morning queue: Could put people off
  - Still to decide
    - Online orders: From day one, or later?`,
    },
    {
      kind: "flashcards",
      title: "Barista training cards",
      data: deck([
        { front: "What are the weekday opening hours?", back: "7 am to 4 pm.", source: "Opening plan meeting" },
        { front: "When is the café busiest likely to be?", back: "Before 9 am on weekdays.", source: "Neighbor survey" },
        { front: "What do neighbors care about most?", back: "A short wait.", source: "Neighbor survey" },
      ]),
    },
  ],
  questions: ["Write a short email to the team with next steps", "What could delay the opening?", "Summarize the survey in three sentences"],
};

export const TOUR_SAMPLES: Record<TourGoal, TourSample> = { exam, research, work };

/** Lists are ordered by creation time in milliseconds: keep two rows from sharing one. */
const tick = () => new Promise((r) => setTimeout(r, 2));

/** Save a sample as a real notebook; returns its id. `localOnly`: never uploaded by Sync. */
export async function createSample(goal: TourGoal, localOnly: boolean): Promise<string> {
  const s = TOUR_SAMPLES[goal];
  const nb = await createNotebook(s.title, s.description, "", localOnly);
  await setNotebookColor(nb.id, s.color);
  for (const src of s.sources) {
    await addSource(nb.id, "text", src.title, src.text);
    await tick();
  }
  const chat = await createChat(nb.id, s.chat.title);
  await addMessage(chat.id, nb.id, "user", s.chat.question);
  await tick();
  await addMessage(chat.id, nb.id, "assistant", s.chat.answer);
  // The Studio list is newest first, so the one the tour opens is saved last.
  for (const o of [...s.outputs].reverse()) {
    await addArtifact(nb.id, o.kind, o.title, o.data);
    await tick();
  }
  return nb.id;
}
