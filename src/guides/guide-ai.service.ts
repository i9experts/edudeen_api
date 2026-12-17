/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import { normaliseGuide } from './guide.util';

const MODEL = 'claude-opus-5-5';

const DRAFT_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    metaTitle: { type: 'string' },
    metaDescription: { type: 'string' },
    keywords: { type: 'array', items: { type: 'string' } },
    intro: { type: 'string' },
    sections: { type: 'array', items: { type: 'object', properties: { heading: { type: 'string' }, body: { type: 'string' } }, required: ['heading', 'body'], additionalProperties: false } },
    faqs: { type: 'array', items: { type: 'object', properties: { q: { type: 'string' }, a: { type: 'string' } }, required: ['q', 'a'], additionalProperties: false } },
  },
  required: ['title', 'metaTitle', 'metaDescription', 'keywords', 'intro', 'sections', 'faqs'],
  additionalProperties: false,
};

export interface DraftContext {
  title: string; topic: string; targetKeyword: string; keywords: string[];
  categories: string[]; classRange: string | null;
  products: { name: string; store: string; price: string }[];
  productCount: number;
  links: { label: string; path: string }[];
}

const SYSTEM = `You write helpful guide pages for Edudeen (www.edudeen.com), an education marketplace in Pakistan where parents, teachers and schools buy Islamic, school and early-learning books, worksheets and courses from many sellers.

Readers are Pakistani parents (often mothers) and teachers. Write in clear, warm, simple English. Use the Urdu/Roman Urdu words they actually type where natural (qaida, nazra, qawaid, islamiat, masnoon duain, khushkhati, bachon ki kitabein), with a short English explanation the first time.

The page must be genuinely useful on its own: practical steps, what to look for, age/class guidance, common mistakes, a simple routine. It is not an advert. Mention Edudeen only lightly (for example that the picks below are from sellers on Edudeen). Never invent prices, brands, stock, statistics, curriculum rules or quotes. Do not claim a fatwa or religious ruling; for religious practice, keep to widely agreed basics and suggest asking a qualified teacher for details. Do not quote Quran verses or Ahadith with references unless you are certain; prefer describing the teaching.

Format rules for section bodies: plain text paragraphs separated by a blank line; bullet lists as lines starting with "- "; **bold** for a few key words; links only to the Edudeen paths you are given, written as [label](/path). No headings inside bodies, no HTML, no emojis, no tables.`;

/** Writes a first draft of a guide with Claude; the Edudeen team reviews and edits it before publishing. */
@Injectable()
export class GuideAiService {
  private readonly logger = new Logger('GuideAI');

  get available() { return !!process.env.ANTHROPIC_API_KEY; }

  async draft(ctx: DraftContext) {
    if (!this.available) throw new BadRequestException('AI drafting is not set up on the server (ANTHROPIC_API_KEY).');
    const client = new Anthropic();
    const prompt = [
      `Write a guide page.`,
      `Working title: ${ctx.title}`,
      `Brief from the Edudeen team: ${ctx.topic || '(none)'}`,
      `Main search phrase to target (use it naturally in the title, intro and one heading): ${ctx.targetKeyword || ctx.title}`,
      ctx.keywords.length ? `Related phrases parents type (use the natural ones): ${ctx.keywords.join(', ')}` : null,
      ctx.classRange ? `Classes covered: ${ctx.classRange}` : null,
      ctx.categories.length ? `Edudeen categories for this topic: ${ctx.categories.join(', ')}` : null,
      `Edudeen currently has about ${ctx.productCount} live products for this topic. Examples (for context only - do not list them; the page shows live picks automatically):`,
      ...ctx.products.slice(0, 15).map((p) => `- ${p.name} (${p.store}${p.price ? `, ${p.price}` : ''})`),
      ctx.links.length ? `Edudeen pages you may link to (use 2-4 of them inside section bodies):\n${ctx.links.map((l) => `- ${l.label}: ${l.path}`).join('\n')}` : null,
      ``,
      `Return:`,
      `- title: the page H1, max 90 characters.`,
      `- metaTitle: max 60 characters, include the main phrase, end with " | Edudeen".`,
      `- metaDescription: 130-160 characters, specific and inviting.`,
      `- keywords: 5-10 phrases parents search, including Roman Urdu ones.`,
      `- intro: 2-3 sentences that directly answer the main question.`,
      `- sections: 5-7 sections, each 120-200 words, with clear question-style or task-style headings. Total body 800-1100 words.`,
      `- faqs: 5 short questions parents really ask, each answered in 40-80 words.`,
    ].filter((l) => l !== null).join('\n');

    let message: Anthropic.Beta.BetaMessage;
    try {
      message = await client.beta.messages.stream({
        model: MODEL,
        max_tokens: 32000,
        betas: ['server-side-fallback-2026-07-01'],
        // If the main model declines, the same request runs on this model instead of failing.
        fallbacks: [{ model: 'claude-opus-4-8' }],
        thinking: { type: 'adaptive' },
        output_config: { effort: 'high', format: { type: 'json_schema', schema: DRAFT_SCHEMA } },
        system: SYSTEM,
        messages: [{ role: 'user', content: prompt }],
      }).finalMessage();
    } catch (e: any) {
      this.logger.warn(`Guide draft failed: ${e?.message}`);
      throw new ServiceUnavailableException('The AI draft could not be written right now. Please try again in a minute.');
    }
    if (message.stop_reason === 'refusal') throw new ServiceUnavailableException('The AI declined to write this draft. Please rephrase the brief.');
    if (message.stop_reason === 'max_tokens') throw new ServiceUnavailableException('The AI draft was cut off. Please try again.');
    const text = message.content.find((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')?.text;
    if (!text) throw new ServiceUnavailableException('The AI returned no draft. Please try again.');
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { throw new ServiceUnavailableException('The AI draft was not readable. Please try again.'); }
    return normaliseGuide(parsed);
  }
}
