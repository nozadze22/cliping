import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import OpenAI from 'openai';
import { z } from 'zod';
import {
  aiOutputSchema,
  type AiOutput,
} from '../common/schemas/validation.schemas.js';
import type { TranscriptSegment } from './alignment/timestamp-alignment.service.js';

const whisperSegmentSchema = z.object({
  start: z.number(),
  end: z.number(),
  text: z.string(),
});

const whisperVerboseSchema = z.object({
  segments: z.array(whisperSegmentSchema).optional(),
  text: z.string().optional(),
});

const geminiTranscriptSchema = z.object({
  segments: z.array(
    z.object({
      startMs: z.number(),
      endMs: z.number(),
      text: z.string(),
    }),
  ),
});

type AiProvider = 'openai' | 'gemini';

@Injectable()
export class OpenAiService {
  private readonly provider: AiProvider;
  private readonly openai?: OpenAI;
  private readonly gemini?: GoogleGenerativeAI;
  private readonly geminiModel: string;

  constructor(config: ConfigService) {
    const geminiKey = this.resolveGeminiKey(config);
    const openaiKey = config.get<string>('OPENAI_API_KEY')?.trim();

    if (geminiKey) {
      this.provider = 'gemini';
      this.gemini = new GoogleGenerativeAI(geminiKey);
      this.geminiModel =
        config.get<string>('GEMINI_MODEL')?.trim() ?? 'gemini-3.8-flash';
    } else if (openaiKey?.startsWith('sk-')) {
      this.provider = 'openai';
      this.openai = new OpenAI({ apiKey: openaiKey });
      this.geminiModel = '';
    } else {
      throw new Error(
        'Set GEMINI_API_KEY (Google AI Studio) or OPENAI_API_KEY (sk-...)',
      );
    }
  }

  async transcribeGeorgian(audioPath: string): Promise<TranscriptSegment[]> {
    if (this.provider === 'openai') {
      return this.transcribeOpenAi(audioPath);
    }
    return this.transcribeGemini(audioPath);
  }

  async detectClips(segments: TranscriptSegment[]): Promise<AiOutput> {
    if (this.provider === 'openai') {
      return this.detectClipsOpenAi(segments);
    }
    return this.detectClipsGemini(segments);
  }

  /** Accepts GEMINI_API_KEY or a Google key mistakenly stored as OPENAI_API_KEY. */
  private resolveGeminiKey(config: ConfigService): string | undefined {
    const explicit = config.get<string>('GEMINI_API_KEY')?.trim();
    if (explicit) return explicit;

    const fallback = config.get<string>('OPENAI_API_KEY')?.trim();
    if (!fallback || fallback.startsWith('sk-')) return undefined;
    return fallback;
  }

  private async transcribeOpenAi(
    audioPath: string,
  ): Promise<TranscriptSegment[]> {
    const transcription = await this.openai!.audio.transcriptions.create({
      file: createReadStream(audioPath),
      model: 'whisper-1',
      language: 'ka',
      response_format: 'verbose_json',
    });

    const parsed = whisperVerboseSchema.parse(transcription);
    const segments = parsed.segments ?? [];

    if (segments.length > 0) {
      return segments.map((s) => ({
        startMs: Math.round(s.start * 1000),
        endMs: Math.round(s.end * 1000),
        text: s.text.trim(),
      }));
    }

    return [
      {
        startMs: 0,
        endMs: 0,
        text: parsed.text?.trim() ?? '',
      },
    ];
  }

  private async transcribeGemini(
    audioPath: string,
  ): Promise<TranscriptSegment[]> {
    const audio = await readFile(audioPath);
    if (audio.byteLength > 18 * 1024 * 1024) {
      throw new Error(
        'Audio file is too large for Gemini inline upload (max ~18MB). Use a shorter video.',
      );
    }

    const raw = await this.geminiGenerateText(
      [
        {
          inlineData: {
            mimeType: 'audio/mpeg',
            data: audio.toString('base64'),
          },
        },
        {
          text: 'Transcribe this audio in Georgian (ka). Return JSON only: { "segments": [{ "startMs": number, "endMs": number, "text": string }] }. Split into natural phrases with best-effort timestamps.',
        },
      ],
      { responseMimeType: 'application/json' },
    );
    const parsed = geminiTranscriptSchema.parse(
      normalizeTranscriptPayload(JSON.parse(stripJsonFence(raw))),
    );
    return parsed.segments.map((s) => ({
      startMs: Math.round(s.startMs),
      endMs: Math.round(s.endMs),
      text: s.text.trim(),
    }));
  }

  private async detectClipsOpenAi(
    segments: TranscriptSegment[],
  ): Promise<AiOutput> {
    const transcript = this.formatTranscript(segments);

    const completion = await this.openai!.chat.completions.create({
      model: 'gpt-4o-mini',
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content:
            'You identify meaningful short-form clips from Georgian video transcripts. Respond with JSON matching schema: { "clips": [{ "startMs": number, "endMs": number, "title": string, "summary"?: string }] }. Titles and summaries must be in Georgian.',
        },
        { role: 'user', content: transcript },
      ],
    });

    const raw = completion.choices[0]?.message?.content;
    if (!raw) {
      throw new Error('OpenAI returned empty analysis');
    }

    return aiOutputSchema.parse(JSON.parse(raw));
  }

  private async detectClipsGemini(
    segments: TranscriptSegment[],
  ): Promise<AiOutput> {
    const transcript = this.formatTranscript(segments);

    const raw = await this.geminiGenerateText(
      [
        {
          text: `You identify meaningful short-form clips from Georgian video transcripts. Respond with JSON only: { "clips": [{ "startMs": number, "endMs": number, "title": string, "summary"?: string }] } (1-10 clips, each 15-90 seconds). Each title must be a catchy Georgian short-form video title (not English). Each summary must be 1-2 sentences in Georgian describing the clip for social media.\n\nTranscript:\n${transcript}`,
        },
      ],
      { responseMimeType: 'application/json' },
    );
    return aiOutputSchema.parse(
      normalizeClipsPayload(JSON.parse(stripJsonFence(raw))),
    );
  }

  private formatTranscript(segments: TranscriptSegment[]): string {
    return segments
      .map((s) => `[${s.startMs}-${s.endMs}] ${s.text}`)
      .join('\n');
  }

  private geminiModelCandidates(): string[] {
    const fallbacks = [
      'gemini-3.8-flash',
      'gemini-3.7-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash',
    ];
    return [this.geminiModel, ...fallbacks].filter(
      (name, index, all) => Boolean(name) && all.indexOf(name) === index,
    );
  }

  private async geminiGenerateText(
    parts: Parameters<
      ReturnType<GoogleGenerativeAI['getGenerativeModel']>['generateContent']
    >[0],
    generationConfig: { responseMimeType: string },
  ): Promise<string> {
    let lastError: unknown;
    for (const modelName of this.geminiModelCandidates()) {
      try {
        const model = this.gemini!.getGenerativeModel({
          model: modelName,
          generationConfig,
        });
        const result = await model.generateContent(parts);
        return result.response.text();
      } catch (error) {
        if (!geminiModelRetryable(error)) {
          throw error;
        }
        lastError = error;
      }
    }
    throw lastError;
  }
}

function geminiModelRetryable(error: unknown): boolean {
  const status = (error as { status?: number }).status;
  const message = error instanceof Error ? error.message : String(error);
  return (
    status === 404 ||
    status === 503 ||
    /no longer available/i.test(message) ||
    /high demand/i.test(message)
  );
}

function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

/** Gemini often returns a bare array instead of { segments: [...] }. */
function normalizeTranscriptPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return { segments: value };
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.segments)) {
      return obj;
    }
    for (const key of ['transcript', 'items', 'results'] as const) {
      if (Array.isArray(obj[key])) {
        return { segments: obj[key] };
      }
    }
  }
  return value;
}

/** Gemini sometimes returns a bare clips array instead of { clips: [...] }. */
function normalizeClipsPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return { clips: value };
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.clips)) {
      return obj;
    }
  }
  return value;
}