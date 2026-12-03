# Edudeen social autopilot — daily playbook

Every day at about 8 PM Pakistan time, a scheduled Claude session follows this playbook. It designs one post and publishes it to the **Edudeen Facebook Page** and the **linked Instagram account**. Publishing is fully automatic: no approval step.

## Run order

1. **Get the files.**
   - `git fetch origin claude/charming-cray-x8r2hi`
   - `git checkout FETCH_HEAD -- marketing/social-autopilot`
   - Work in `marketing/social-autopilot/`.
2. **Don't post twice.** Run `node publish.js posted-today`.
   - Exit code 0 means today's post is already live: stop and report that.
   - Exit code 1 means continue.
   - If it fails with an authentication or permission error, stop. Report the exact error and that nothing was posted. The Page token may have expired.
3. **Read today's plan.** Use `calendar/<YYYY-MM>.json` for today's date in Asia/Karachi.
   - If there is no file or no entry, write today's brief yourself using the series rotation below.
   - Run `node publish.js recent 30` and don't repeat a topic or headline from the last 30 posts.
4. **Choose one feed post.** Use the day's Instagram/Facebook feed item: 154 Shelves, Jumu'ah, Weekly roundup or Teacher Tuesday.
   - If the day only has video items (Seller Stories, Launch, Reels), turn the best one into a still post. Use an Ask the Teacher/Ustadh question as a `list` post with 3 practical answers, or the day's Story shelf as a "Today's shelf" `hero` post.
   - Never publish placeholders such as "[Founding seller name]".
5. **Design.** Write `out/<date>.json` (spec fields are documented at the top of `render.js`).
   - Render it with `node render.js out/<date>.json out/<date>.png`.
   - If the script reports `overflow: true` or exits 3, shorten the text and render again.
   - Open the PNG and check it: no clipped text, and the text reads well.
6. **Write the caption** to `out/<date>.txt`:
   - English first: a hook line, 2–4 short lines, then a call to action.
   - Then a blank line and a short Urdu version (1–2 lines, natural Urdu, not word-for-word).
   - Then the link: `https://www.edudeen.com/?utm_source=<facebook_instagram>&utm_medium=social&utm_campaign=<campaign>`. The caption must contain `edudeen.com`.
   - Then 4–8 hashtags, always including `#Edudeen`.
   - Under 2,000 characters in total.
7. **Publish** with `node publish.js post out/<date>.png out/<date>.txt`.
   - If Instagram fails after Facebook succeeded, retry Instagram once with `--instagram-only`.
   - Never retry Facebook (that would create a duplicate).
8. **Report** the post links, the headline and anything that went wrong.

## Series rotation (when no calendar entry exists)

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
- **Commerce.** No prices, discounts or offers unless they are in the calendar.
- **Credentials.** Never put the Page token in files, logs or commits. The environment's network proxy adds it to graph.facebook.com requests.

## Stopping or pausing

The schedule is a scheduled task named **Edudeen daily social post**. Ask Claude to pause, resume or delete it, or to change the time.
