import React from "react";
import { Composition } from "remotion";
import { DateBadge, DateBadgeProps } from "./DateBadge";

const DEFAULT_PROPS: DateBadgeProps = {
  dateText: "1941",
  labelText: "عام حاسم",
  x: 0.22,
  y: 0.22,
  accentColor: "#6C9BFF",
  scale: 1,
  fps: 30,
  durationInFrames: 90,
  width: 1920,
  height: 1080,
};

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="DateBadge"
      component={DateBadge}
      durationInFrames={90}
      fps={30}
      width={1920}
      height={1080}
      defaultProps={DEFAULT_PROPS}
      calculateMetadata={({ props }: { props: DateBadgeProps }) => {
        const fps = Math.max(15, Math.min(60, Number(props.fps) || 30));
        const durationInFrames = Math.max(15, Number(props.durationInFrames) || Math.round(fps * 2.5));
        const width = Math.max(320, Number(props.width) || 1920);
        const height = Math.max(240, Number(props.height) || 1080);
        return {
          fps,
          durationInFrames,
          width,
          height,
          props: { ...props, fps, durationInFrames, width, height },
        };
      }}
    />
  );
};
