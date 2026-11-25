import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, NotFoundException } from '@nestjs/common';
import { Queue } from 'bullmq';
import { PrismaService } from '../../database/prisma.service.js';
import { VIDEO_PIPELINE_QUEUE } from '../../queue/queue.constants.js';
import { R2Service } from '../../storage/r2.service.js';
import type { VideoPipelineJobData } from '../../workers/video-pipeline.processor.js';

@Injectable()
export class VideosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly r2: R2Service,
    @InjectQueue(VIDEO_PIPELINE_QUEUE) private readonly queue: Queue,
  ) {}

  async enqueue(sourceUrl: string, userId?: string) {
    const video = await this.prisma.video.create({
      data: { sourceUrl, userId, status: 'queued' },
    });

    await this.prisma.backgroundJob.create({
      data: {
        queue: VIDEO_PIPELINE_QUEUE,
        status: 'queued',
        payload: { videoId: video.id },
      },
    });

    await this.queue.add('process', { videoId: video.id } satisfies VideoPipelineJobData);

    return video;
  }

  findOne(id: string) {
    return this.prisma.video.findUnique({
      where: { id },
      include: {
        clips: { orderBy: { startMs: 'asc' } },
      },
    });
  }

  async getClipDownload(clipId: string) {
    const clip = await this.prisma.clip.findUnique({ where: { id: clipId } });
    if (!clip?.r2Key) {
      throw new NotFoundException('Clip not found or not ready');
    }

    const title = clip.title?.trim() || 'clip';
    const downloadUrl = await this.r2.getPresignedDownloadUrl(clip.r2Key, title);

    return {
      downloadUrl,
      title: clip.title,
      summary: clip.summary,
      startMs: clip.startMs,
      endMs: clip.endMs,
      filename: `${title}.mp4`,
    };
  }
}
