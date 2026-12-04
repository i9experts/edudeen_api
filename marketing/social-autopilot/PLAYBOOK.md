# Edudeen social autopilot — daily playbook

Every day at about 8 PM Pakistan time, a scheduled Claude session follows this playbook. It designs one post and publishes it to the **Edudeen Facebook Page**. Publishing is fully automatic: no approval step.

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
3. **Choose today's post type.**
   - Product posts are the default. Use them on about six days out of seven, chosen at random and mixed through the week.
   - **Friday:** a Jumu'ah quote post (`quote` layout, gold theme).
   - Seasonal moments can replace a product post, but they should still feature matching products where possible.
   - Seasonal moments: Ramadan and Eid, back to school, exam season, winter and summer holidays.
4. **Pick the products.**
   - Run `node publish.js recent 30 > out/recent.json`, then `node picks.js --exclude out/recent.json > out/pick.json`.
   - `picks.js` reads the live catalogue (api.edudeen.com). It mostly returns the **latest listings**, and **top products** ranked by real sales, then wishlists and views. It rotates across collections (Quran & Tajweed, Islamic Studies, Arabic, Textbooks, Early Learning and others) and skips products already posted.
   - It returns one of three modes:
     - `single`: one featured product.
     - `collection`: 3–4 new products from one collection, from different sellers where possible.
     - `top`: top picks.
   - If the pick repeats yesterday's collection, run it again with `--seed <another number>`.
   - Use only products that look right: a real cover photo, a sensible title, nothing placeholder-like.
5. **Design.** Write `out/<date>.json` (spec fields are documented at the top of `render.js`).
   - `single`: the **`highlight` layout** (owner-approved design, 4 Dec 2026; see `layouts/highlight.js`). Fill it in like this:
     - `eyebrow`: "Product Highlight", or "New Arrival" when listed in the last 7 days, or "Top Pick" if it has sales.
     - `title`: the product name, tidied (fix casing and spacing; drop sizes or codes that make it long, e.g. "(Large)"). Keep it under about 45 characters.
     - `description`: one sentence (at most 90 characters) on why it's worth having. Base it on the product's real details; never invent contents.
     - `bullets`: 3–4 short facts (at most 30 characters each) taken from the product data: language or translation, format, level or age, category, and "Cash on delivery".
     - `price`: "Rs 1,700" from the API (PKR). `seller`: the store name. `image`: the product photo. `cta`: "Shop now".
     - Keep the default bottom band (Cash on Delivery · Trusted Sellers · Delivered to You).
   - `collection` / `top`: `collection` layout, paper theme.
     - Eyebrow: "New this week" or "Top picks".
     - Title: e.g. "Islamic Studies picks" or "New Hadith books".
     - Items: image, short name, price for each product.
   - Render it with `node render.js out/<date>.json out/<date>.png`.
   - If the script reports `overflow: true` or exits 3, shorten the names or the title and render again.
   - Open the PNG and check it: covers load, no clipped text, and the text reads well.
6. **Write the caption** to `out/<date>.txt`:
   - English first: a hook line, 2–4 short lines, then a call to action.
   - Then a blank line and a short Urdu version (1–2 lines, natural Urdu, not word-for-word).
   - For product posts: say who each book or product is for and why it's worth having (from its title, author or publisher, and category; never invent contents). Name the seller and the price.
   - Then the link(s): the product page URL(s) from `pick.json` (`https://www.edudeen.com/product/<slug>`), with `?utm_source=facebook_instagram&utm_medium=social&utm_campaign=daily_post` added. For a collection, list each product with its link. The caption must contain `edudeen.com`. 
   - Then 4–8 hashtags, always including `#Edudeen`.
   - Under 2,000 characters in total.
7. **Publish** with `node publish.js post out/<date>.png out/<date>.txt --facebook-only`.
   - If publishing fails, run `node publish.js posted-today` before trying again: never create a duplicate post.
8. **Report** the Facebook post link, the headline and anything that went wrong.

## Series rotation (for non-product days, or when no products are suitable)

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
