import { fileURLToPath } from "node:url";
import { createLocalHtmlVideoExecutor } from "@hypit/render-local/video";
import {
  openNleDeliveryService,
} from "@hypit/nle/delivery";
import { openNodeProjectHost, readNodeProjectManifest } from "@hypit/project/node";

const root = fileURLToPath(new URL(".", import.meta.url));
const manifest = await readNodeProjectManifest(root);
const electronPath = process.env.HYPIT_ELECTRON_PATH?.trim();
const ffmpegPath = process.env.HYPIT_FFMPEG_PATH?.trim();
const ffprobePath = process.env.HYPIT_FFPROBE_PATH?.trim();
const renderer = electronPath ? "electron" : "chromium";
const deliveryName = process.env.HYPIT_DELIVERY_NAME?.trim() || `ranking-jensen-${renderer}.mp4`;
const executor = createLocalHtmlVideoExecutor({
  ...(electronPath ? { electronPath } : {}),
  ...(ffmpegPath ? { ffmpegPath } : {}),
  ...(ffprobePath ? { ffprobePath } : {}),
});
const host = await openNodeProjectHost({ root });
const delivery = openNleDeliveryService({ host, executor });
try {
  const handle = await delivery.start({
    document: process.argv[2] ?? "timeline.svml",
    destination: `deliveries/${deliveryName}`,
    renderer,
    profile: {
      picture: {
        width: 720,
        height: 1280,
        frameRate: { numerator: 24, denominator: 1 },
        background: "#090a0f",
        quality: "standard",
      },
      audio: { sampleRate: 48000, channels: 2 },
    },
  });
  await new Promise((resolveAction, rejectAction) => {
    let lastStage;
    const unsubscribe = delivery.subscribe(handle, observation => {
      const progress = observation.state === "running" ? observation.progress : undefined;
      const stage = progress?.phase === "visual" ? progress.attempt : progress?.phase ?? observation.state;
      if (progress?.phase === "visual") {
        const { completedFrames, totalFrames } = progress;
        if (stage !== lastStage || completedFrames % 120 === 0 || completedFrames === totalFrames) {
          process.stdout.write(`${progress.attempt === "retry" ? "Retrying picture" : "Rendering picture"} ${completedFrames}/${totalFrames} frames\n`);
        }
      } else if (stage !== lastStage) {
        process.stdout.write(`${stage}\n`);
      }
      lastStage = stage;
      if (observation.state === "complete" || observation.state === "cancelled") {
        unsubscribe(); resolveAction();
      } else if (observation.state === "failed") {
        unsubscribe(); rejectAction(new Error(observation.diagnostic));
      }
    });
  });
} finally {
  delivery.close();
  await host.close();
}
