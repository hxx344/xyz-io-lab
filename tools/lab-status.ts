// 只读取版本与最近回执。通道失联时仍显示采集端状态。
import { labHost } from './lab-host.ts';
import { channelCovers, getProgress, publishedVersion } from './lab-report.ts';
import { timingStatus } from './lab-timing.ts';

if (import.meta.main) {
  const [remote, signed] = await Promise.allSettled([
    Promise.resolve().then(() => getProgress(labHost(process.argv[2]))), publishedVersion(),
  ]);
  const running = remote.status === 'fulfilled' ? remote.value : null;
  const published = signed.status === 'fulfilled' ? signed.value : null;
  console.log(JSON.stringify({ published, running, timing: timingStatus() }));
  if (!running || !published || !channelCovers(running, published)) process.exitCode = 1;
}
