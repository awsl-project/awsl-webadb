import { memo } from "react";

export const LakeWallpaper = memo(function LakeWallpaper() {
  return (
    <div className="lake-wallpaper" aria-hidden="true">
      <svg viewBox="0 0 1440 540" preserveAspectRatio="none">
        <defs>
          <linearGradient id="lake-water" x2="0" y2="1">
            <stop stopColor="var(--horizon)" />
            <stop offset=".38" stopColor="var(--water)" />
            <stop offset="1" stopColor="var(--deep)" />
          </linearGradient>
          <path id="fir" d="M0 0l-5-2 1-5-12 2 6-8-12 1 12-14-8 1 11-15-6 2 9-15-4 2 8-24 7 23-3-1 9 15-6-2 10 14-7-1 12 15-11-2 7 10L3-7 4 0Z" />
        </defs>
        <g fill="var(--cloud)">
          <path d="M0 42q100-8 135 3l93 7 144 2-84 5-213 1L0 65Zm942 29 106-5 73-1q45-12 92-5l114 7-233 6Z"/>
          <path d="M188 94l131-4 84 4 148 3-214 4Zm1053 9 112-7 87 2v7Z" />
        </g>
        <g fill="none" stroke="var(--ridge)" strokeWidth="2" strokeLinecap="round">
          <path d="M309 126q9 0 13 6 5-10 16-12m17-19q7 1 10 5 3-6 10-7m-95 11 7 4 8-7"/>
        </g>
        <path fill="var(--distant)" d="M0 250V130l128-8 86 48 61-14 31 8 60-26 23 6 35-7 69 35 20-3 76 27 82-14 37 9 55-16 51 8 52-21 39 7 39-12 61 9 81-35 49 7 29-14 82 37 94-47 100 10v128Z"/>
        <path fill="var(--mist)" d="M0 247V99l130 41 61-3 93 42 88-11 56 21 64-4 88 21 56-2 48 18 158-28 31 6 72-17 69 7 67-10 76 4 66-18 108-21 119-32v145Z" />
        <path fill="var(--ridge)" d="M0 244V70l43 14 22 16 35 9 84 51 49 9 68 27 129 17 41 12 146 16Zm763-2 132-15 87-18 74-5 126-44 65-9 80-46 60-13 53-26v185Z"/>
        <path fill="url(#lake-water)" d="M0 239h1440v301H0z" />
        <g fill="var(--cloud)">
          <path d="m855 244 291 1-84 4-77-2Zm156 8 97 1-27 4Zm-163 16 226-7 88 4-165 1Zm145 10 130-5-15 5Zm26 11 67-3-6 2Zm-60 17 164-7-52 5Z" />
          <path d="m331 258 323-6-54 4Zm-8 31 313-6-45 4Zm220 33 358-4-210 6Zm278-19 95-6-33 4Zm-461 60 360-6-240 6Z" />
        </g>
        <path fill="var(--island)" d="M0 136l54 26 35 7 55 36 80 15 63 17 133 11 61 12H0zm1440 23-63 26-39 4-70 36-128 13-36 8h336Z" />
        <path fill="var(--shore)" d="M0 181q117 86 250 91l104 18H0Zm1440 32-85 20-44 26-136 24-37 17h302Z" />
        <g fill="var(--pines)">
          {Array.from({ length: 64 }, (_, i) => {
            const x = (i % 32) * 10;
            const y = 291 + x * .48 + 7 * Math.sin(x / 42);
            const scale = (1 - x / 330) * (1.1 + .7 * Math.cos(i * 13.4));
            return <use key={i} href="#fir" transform={`translate(${i < 32 ? x : 1440 - x} ${y}) scale(${scale})`} />;
          })}
          <path d="M0 262q193 83 324 153l198 19 75 106H0Zm1440-3q-128 54-217 113l-139 53-109 15-89 100h554Z" />
        </g>
        <path fill="var(--near)" d="M0 320q220 132 362 147l147 11 100 62H0Zm1440 46q-204 103-359 98l-205 76h564Z"/>
      </svg>
    </div>
  );
});
