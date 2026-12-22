import type { VRM } from "@pixiv/three-vrm";
import { MathUtils } from "three";
import type { Caption } from "./live-transcript.ts";

export type AvatarInput = { level: number; thinking: boolean; caption?: Caption };

// GPT-Live delivers fragments, so match the accumulated assistant caption.
const BACKCHANNEL =
  /^(?:うん(?:うん)?|はい|ええ|なるほど|そうですね|そうなんですね|たしかに|確かに|へえ|m+[- ]?hm+|uh[- ]?huh|yeah|yep|right|okay|i see|got it|嗯+|对|好的|明白了|是的)(?:[、。,.!?！？，…\s]|$)/iu;

export function createAvatarMotion(vrm: VRM, random = Math.random) {
  const { humanoid, lookAt, springBoneManager: springs } = vrm;
  const neck = humanoid.getNormalizedBoneNode("neck");
  const head = humanoid.getNormalizedBoneNode("head");
  const neckRest = neck?.rotation.clone();
  const headRest = head?.rotation.clone();
  // The bundled VRoid also defines body and clothing springs. Keep only the hair and its colliders.
  if (springs) {
    for (const joint of springs.joints) {
      if (!joint.bone.name.startsWith("J_Sec_Hair")) springs.deleteJoint(joint);
    }
  }

  let previousCaption: Caption | undefined;
  let noddedId: string | undefined;
  let nodDelay = Infinity;
  let nodElapsed = Infinity;
  let thinkingTime = 0;
  let tilt = 0;
  let side = 1;
  let glanceIn = 1 + random() * 2;
  let glanceYaw = 0;
  let glancePitch = 0;
  let wasReduced = false;

  return (delta: number, input: AvatarInput | undefined, reduced: boolean, viewYaw = 0, viewPitch = 0) => {
    const caption = input?.caption;
    if (!input || reduced || !delta) {
      // Do not replay old speech when returning from a hidden tab or reduced motion.
      noddedId = caption?.id;
      nodDelay = Infinity;
      nodElapsed = Infinity;
    } else if (caption && caption !== previousCaption) {
      // Allow the next fragment to disambiguate a word prefix such as 「はい」 in 「はいしゃ」.
      const match =
        caption.id !== noddedId &&
        nodElapsed > 1.2 &&
        caption.end - caption.start <= 1200 &&
        BACKCHANNEL.test(caption.text.trimStart());
      nodDelay = match ? 0.09 : Infinity;
    }
    previousCaption = caption;
    nodElapsed += delta;
    nodDelay -= delta;
    if (nodDelay <= 0) {
      noddedId = caption?.id;
      // Even a slow first frame should show the nod, then return in real time.
      nodElapsed = Math.min(-nodDelay, 0.19);
      nodDelay = Infinity;
    }
    const nod = 4 * (MathUtils.smoothstep(nodElapsed, 0, 0.19) - MathUtils.smoothstep(nodElapsed, 0.19, 0.54));

    // Ignore short backend round trips and settle back toward the listener when speech starts.
    const waiting = !reduced && input?.thinking && input.level === 0 && nodElapsed > 0.54;
    if (waiting && !thinkingTime && Math.abs(tilt) < 0.05) side = random() < 0.5 ? -1 : 1;
    thinkingTime = waiting ? thinkingTime + delta : 0;
    const thinking = thinkingTime > 0.3;
    tilt = reduced ? 0 : MathUtils.damp(tilt, thinking ? side : 0, thinking ? 4 : 7, delta);
    const pitch = MathUtils.degToRad(nod);
    const roll = MathUtils.degToRad(4.5 * tilt);
    if (neck && neckRest) {
      neck.rotation.x = neckRest.x + pitch * 0.3;
      neck.rotation.z = neckRest.z + roll * 0.6;
    }
    if (head && headRest) {
      head.rotation.x = headRest.x + pitch * (neck ? 0.7 : 1);
      head.rotation.z = headRest.z + roll * (neck ? 0.4 : 1);
    }

    if (lookAt) {
      // Brief, irregular fixations around the viewer. VRM maps these angles to each eye's own limits.
      glanceIn -= delta;
      if (glanceIn <= 0) {
        const away = glanceYaw === 0;
        glanceYaw = away ? (random() < 0.5 ? -1 : 1) * (6 + random() * 8) : 0;
        glancePitch = away ? (random() - 0.5) * 10 : 0;
        glanceIn = away ? 0.3 + random() * 0.55 : 1.5 + random() * 2.5;
      }
      const yaw = MathUtils.radToDeg(viewYaw) + (thinking ? side * 18 : glanceYaw);
      const gazePitch = MathUtils.radToDeg(viewPitch) - nod + (thinking ? -10 : glancePitch);
      lookAt.yaw = reduced ? 0 : MathUtils.damp(lookAt.yaw, yaw, 25, delta);
      lookAt.pitch = reduced ? 0 : MathUtils.damp(lookAt.pitch, gazePitch, 25, delta);
    }

    // Use elapsed time for speech cues, but bound the physics step after a slow frame.
    vrm.update(reduced ? 0 : Math.min(delta, 0.05));
    if (reduced && !wasReduced) springs?.reset();
    wasReduced = reduced;
  };
}
