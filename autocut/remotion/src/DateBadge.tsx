import React from "react";
import {
  AbsoluteFill,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";

export interface DateBadgeProps {
  dateText: string;
  labelText?: string;
  x?: number;
  y?: number;
  accentColor?: string;
  scale?: number;
  fps?: number;
  durationInFrames?: number;
  width?: number;
  height?: number;
}

const FONT_STACK =
  '"IBM Plex Sans Arabic", "Cairo", "Tajawal", "Segoe UI", "Tahoma", "Arial", sans-serif';

export const DateBadge: React.FC<DateBadgeProps> = ({
  dateText,
  labelText = "",
  x = 0.22,
  y = 0.22,
  accentColor = "#6C9BFF",
  scale = 1,
}) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames, width, height } = useVideoConfig();

  // Clamp coordinates strictly inside safe frame margin so badge never clips at screen edges
  const safeX = Math.max(0.12, Math.min(0.88, Number.isFinite(x) ? x : 0.22));
  const safeY = Math.max(0.12, Math.min(0.88, Number.isFinite(y) ? y : 0.22));

  // Responsive scale relative to 1080p reference height
  const baseScale = Math.max(0.55, Math.min(1.6, (height / 1080) * (Number(scale) || 1)));

  // Smooth spring entrance
  const enter = spring({
    frame,
    fps,
    config: { damping: 16, stiffness: 135, mass: 0.9 },
  });

  // Clean exit over final 12 frames (~0.4s at 30fps)
  const exitFrames = Math.min(12, Math.max(6, Math.floor(durationInFrames * 0.2)));
  const exitStart = Math.max(1, durationInFrames - exitFrames);
  const exitProgress = interpolate(frame, [exitStart, durationInFrames - 1], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const opacity = interpolate(enter, [0, 0.55], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  }) * (1 - exitProgress);

  const slideY = (1 - enter) * 18 - exitProgress * 12;
  const popScale = 0.9 + 0.1 * enter;
  const accentDraw = interpolate(frame, [2, Math.max(10, Math.round(fps * 0.45))], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const posX = safeX * width;
  const posY = safeY * height;
  const cleanDate = String(dateText || "").trim() || "—";
  const cleanLabel = String(labelText || "").trim();

  return (
    <AbsoluteFill style={{ backgroundColor: "transparent", pointerEvents: "none" }}>
      <div
        dir="rtl"
        lang="ar"
        style={{
          position: "absolute",
          left: posX,
          top: posY,
          transform: `translate(-50%, -50%) translateY(${slideY}px) scale(${baseScale * popScale})`,
          opacity,
          fontFamily: FONT_STACK,
          display: "inline-flex",
          alignItems: "center",
          gap: 16,
          padding: cleanLabel ? "14px 22px 14px 24px" : "13px 22px",
          borderRadius: 18,
          background:
            "linear-gradient(135deg, rgba(16, 22, 34, 0.88) 0%, rgba(23, 31, 46, 0.84) 100%)",
          border: `1.5px solid rgba(255, 255, 255, 0.16)`,
          boxShadow: "0 14px 36px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.1)",
          overflow: "hidden",
          maxWidth: Math.round(width * 0.56),
          whiteSpace: "nowrap",
        }}
      >
        {/* Subtle animated right-side accent bar (RTL start edge) */}
        <div
          style={{
            position: "absolute",
            right: 0,
            top: 0,
            bottom: 0,
            width: 5,
            background: accentColor,
            transform: `scaleY(${accentDraw})`,
            transformOrigin: "center top",
          }}
        />

        {/* Calendar icon */}
        <div
          style={{
            width: 52,
            height: 52,
            borderRadius: 13,
            background: `${accentColor}26`,
            border: `1px solid ${accentColor}66`,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <svg
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke={accentColor}
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="3" y="4" width="18" height="18" rx="3" />
            <line x1="16" y1="2" x2="16" y2="6" />
            <line x1="8" y1="2" x2="8" y2="6" />
            <line x1="3" y1="10" x2="21" y2="10" />
          </svg>
        </div>

        {/* Date + optional Arabic label */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-start",
            justifyContent: "center",
            gap: 2,
          }}
        >
          <div
            style={{
              fontSize: 42,
              fontWeight: 800,
              lineHeight: 1.08,
              color: "#FFFFFF",
              letterSpacing: "0.01em",
              textShadow: "0 2px 10px rgba(0,0,0,0.35)",
              unicodeBidi: "plaintext",
            }}
          >
            {cleanDate}
          </div>
          {cleanLabel ? (
            <div
              style={{
                fontSize: 20,
                fontWeight: 600,
                lineHeight: 1.3,
                color: "rgba(226, 232, 240, 0.9)",
                unicodeBidi: "plaintext",
              }}
            >
              {cleanLabel}
            </div>
          ) : null}
        </div>
      </div>
    </AbsoluteFill>
  );
};
