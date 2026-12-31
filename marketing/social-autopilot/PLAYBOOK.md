# Edudeen social autopilot — daily playbook

On **Wednesday, Friday and Sunday** at about 8 PM Pakistan time, a scheduled Claude session follows this playbook. It designs one post and publishes it to the **Edudeen Facebook Page**. Publishing is fully automatic: no approval step.

**Monday, Tuesday, Thursday and Saturday are reel days** (owner's decision, 31 Dec 2026). The team posts its own "Ek Sawal, Ek Kitaab" reels on those days (scripts in `reels/`), and the autopilot posts nothing.

**Facebook only for now** (owner's decision, 3 Dec 2026). Always publish with `--facebook-only`, and don't post to Instagram even if it becomes linked, until the owner asks.

## Run order

1. **Get the files.**
   - `git fetch origin claude/charming-cray-x8r2hi`
   - `git checkout FETCH_HEAD -- marketing/social-autopilot`
   - Work in `marketing/social-autopilot/`.
2. **Don't post twice.** Run `node publish.js posted-today`.
   - Exit code 0 means today's post is already live: stop and report that.
   - Exit code 1 means continue.
   - If it fails with an authentication or permission error, stop. Report the exact error and that nothing was posted. The Page token may have expired.
3. **Choose today's format** from the owner-approved weekly mix (31 Dec 2026: 2 product posts a week). Use the weekday in Asia/Karachi:

   | Day | Format | Layout file |
   |---|---|---|
   | Wed | Product Highlight | `layouts/highlight.js` |
   | Fri | Jumu'ah quote | `quote` layout, gold theme |
   | Sun, odd ISO week | Spotlight | `layouts/spotlight.js` |
   | Sun, even ISO week | This or That | `layouts/versus.js` |
   | Mon, Tue, Thu, Sat | **Reel day: post nothing.** Stop and report "Reel day: no autopilot post". | — |

   - Get the ISO week number with `date +%V`.
   - Top Shelf (`layouts/shelf.js`) is kept for special occasions only, e.g. a back-to-school or Ramadan list, in place of the Sunday post.
   - A seasonal moment (Ramadan, Eid, back to school, exams, holidays) changes the theme of the hook and the products picked, never the format.
4. **Pick the products.**
   - First run `node publish.js recent 30 > out/recent.json`. Then run the picker for today's format:
     - Highlight and Spotlight: `node picks.js --exclude out/recent.json --mode single > out/pick.json`
     - This or That: `node picks.js --exclude out/recent.json --mode collection --count 2 > out/pick.json`. The two products must come from the same collection.
     - Top Shelf: `node picks.js --exclude out/recent.json --mode collection --count 5 > out/pick.json`. Use 3–5 products.
   - `picks.js` reads the live catalogue (api.edudeen.com). It favours the **latest listings**, ranks **top products** by real sales (then wishlists and views), rotates across collections and skips products already posted.
   - If the pick repeats yesterday's collection, or a product photo looks wrong, run it again with `--seed <another number>`.
   - Use only products with a real cover photo and a sensible title, nothing placeholder-like.
5. **Design.** Write `out/<date>.json`. The fields for each format are listed at the top of each layout file.
   - **Every format:**
     - Tidy product names (fix casing and spacing; drop sizes and codes). Keep them short.
     - Prices come from the API, written as "Rs 1,700".
     - Never invent what a book contains.
   - **Highlight** (`"layout":"highlight"`):
     - `eyebrow`: "New Arrival" (listed in the last 7 days), "Top Pick" (it has sales), or "Product Highlight".
     - `title`: under about 45 characters.
     - `description`: at most 90 characters.
     - `bullets`: 3–4 facts from the product data, at most 30 characters each. Include "Cash on delivery".
     - Also fill in `price`, `seller` and `image`, and set `cta` to "Shop now".
   - **Spotlight** (`"layout":"spotlight"`):
     - `hook`: a short, warm question that a parent, student or teacher would stop for. At most 50 characters, e.g. "Tonight's bedtime story: a Prophet's adventure?"
     - `hookAccent`: the last few words of the hook, shown in gold.
     - `kicker`: "New Arrival" or "Top Pick".
     - Also fill in `title`, `price`, `seller` and `image`.
   - **This or That** (`"layout":"versus"`):
     - `eyebrow`: "This or That".
     - `question`: e.g. "Which Seerah book would you gift your child?"
     - `prompt`: "Comment".
     - `items`: two entries, each with `image`, `name` and `price`.
   - **Top Shelf** (`"layout":"shelf"`):
     - `eyebrow`: "New this week".
     - `title`: under 30 characters, on one line, e.g. "5 New Islamic Books for Kids".
     - `subtitle`: one line.
     - `items`: 3–5 entries, each with `image`, `name` and `price`.
   - Render it with `node render.js out/<date>.json out/<date>.png`.
   - If the script reports `overflow: true` or exits 3, shorten the text and render again.
   - **Always open the PNG and check it** before publishing: covers load, no text overlaps or is clipped, and it looks polished.
6. **Write the caption** to `out/<date>.txt`:
   - **Roman Urdu first.** The Page's audience responds best to the natural Roman Urdu its best reels use.
     - Open with a hook: a parent's question or a bold line, e.g. "Bacha mobile chhorta nahi?"
     - Follow with 2–4 short lines in Roman Urdu.
     - Then one short English line for non-Urdu readers.
     - End with an engagement ask that suits the format:
       - This or That: "Comment A or B 👇"
       - Top Shelf: "Save this for your next order 🔖" or "Which number would you pick?"
       - Highlight and Spotlight: a question people can answer in one word or number (e.g. "Aap ke bachay ki umar? Comment mein likhiye 👇"), plus "Order karein" with the link.
   - Then a blank line and one short line in Urdu script (natural Urdu, not word-for-word).
   - For product posts: say who each book or product is for and why it's worth having (from its title, author or publisher, and category; never invent contents). Name the seller and the price.
   - Then the link(s): the product page URL(s) from `pick.json` (`https://www.edudeen.com/product/<slug>`), with `?utm_source=facebook_instagram&utm_medium=social&utm_campaign=daily_post` added. For a collection, list each product with its link. The caption must contain `edudeen.com`. 
   - Then 4–8 hashtags, always including `#Edudeen`.
   - Under 2,000 characters in total.
7. **Publish** with `node publish.js post out/<date>.png out/<date>.txt --facebook-only`.
   - If publishing fails, run `node publish.js posted-today` before trying again: never create a duplicate post.
8. **Report** the Facebook post link, the headline and anything that went wrong.

## Fallback topics (only when no suitable products are available today)

| Day | Series | Layout |
|---|---|---|
| Mon | 154 Shelves: one shelf (category/subcategory) explained for parents | hero, navy |
| Tue | Teacher Tuesday: a practical classroom or home-teaching tip | list, paper |
| Wed | 154 Shelves | hero, navy |
| Thu | Ask the Ustadh / Ask the Teacher: a parent's question with 3 answers | list, paper |
| Fri | Jumu'ah: a short, authentic Qur'an verse or well-known sahih hadith on knowledge, character or family, with its reference | quote, gold |
| Sat | Little Learners: an activity idea for ages 5–11 | list, navy |
| Sun | Weekly roundup or "Did you know?" about using Edudeen | list or hero, paper |

Seasonal moments take priority over the rotation:
- Ramadan and Eid
- back to school
- exam season
- Rabi al-Awwal: respectful Seerah learning, not celebration claims
- winter and summer holidays

Edudeen's top-level categories are listed in `src/categories/global-taxonomy.data.ts` (for example Quran & Tajweed, Islamic Studies, Arabic Language, Islamic Lifestyle & Family, Languages, Mathematics, Science, Early Learning, Exam Prep & Past Papers, Teacher Resources, Textbooks & Books, Educational Toys & Games, Homeschool & Parenting, Courses & Live Classes). The calendar's `Shelves` names are real subcategories.

## Rules

- **Brand.**
  - Colours: navy #154374 and gold #D3AF04.
  - Font: Barlow.
  - Tagline: "Buy. Sell. Inspire Muslim Minds."
  - Tone: warm, respectful, practical; written for Muslim parents, teachers and students.
- **No unconfirmed claims.**
  - Don't claim filters by exam board, age or language, 16 languages, custom domains, card payments, or any numbers (users, sellers, products) unless they are confirmed live.
  - Safe to say: shop by class (Class 1 to O Levels), Islamic learning shelves, cash on delivery in Pakistan, English and Urdu, sellers can open a store.
- **Religious content.**
  - Quote only verses with their reference (Surah:Ayah) and well-known authentic hadith with the collection name.
  - No fatwas, no sectarian topics, no images of prophets or companions.
- **People.** No faces of children. Use no person's name or photo without consent.
- **Commerce.** Show only prices read from the live API that day. Don't mention discounts or offers unless the API or calendar shows them.
- **Credentials.** Never put the Page token in files, logs or commits. The environment's network proxy adds it to graph.facebook.com requests.

## Stopping or pausing

The schedule is a scheduled task named **Edudeen daily social post**. Ask Claude to pause, resume or delete it, or to change the time.
