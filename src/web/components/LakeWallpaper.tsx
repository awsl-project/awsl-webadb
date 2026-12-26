import { memo } from "react";

export const LakeWallpaper = memo(function LakeWallpaper() {
  return (
    <div className="lake-wallpaper" aria-hidden="true">
      <svg className="lake-landscape" viewBox="0 0 1440 540" preserveAspectRatio="none">
        <defs>
          <linearGradient id="lake-water" x2="0" y2="1">
            <stop stopColor="var(--horizon)" />
            <stop offset=".38" stopColor="var(--water)" />
            <stop offset="1" stopColor="var(--deep)" />
          </linearGradient>
          <linearGradient id="lake-fog" x2="0" y2="1">
            <stop stopColor="var(--ridge)" />
            <stop offset="1" stopColor="var(--horizon)" stopOpacity=".78" />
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
        <path fill="url(#lake-fog)" d="M0 245V74l200 43 68-37 40 11 67-22 26 7 40-25 25 7 48 35 23 10 36 38 54 25 92 24 84 25 60 30Z"/>
        <path fill="var(--cloud)" d="m268 80 40 11 67-22 26 7 40-25 25 7 48 35-36-10-10-7 6 13-34-23-15 21 7-23-35 21-23-9-33 17 5-7-39 13Z" />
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
          {[0, 1].map(side => (
            <g key={side} transform={side ? "translate(1440 8) scale(-1 1)" : undefined}>
              {Array.from({ length: 55 }, (_, i) => {
                const x = i * 7;
                const y = 236 + x * .3 + 8 * Math.sin(x / 50);
                const scale = (1 - x / 400) * (1.35 + .85 * Math.cos(i * 12.17 + side));
                return <use key={i} href="#fir" transform={`translate(${x} ${y}) scale(${scale * .65} ${scale})`} />;
              })}
              <path d="M0 214q120 53 219 85l86 24 76 23 40 6-18 7H0Z" />
              <path opacity=".4" d="M0 355h421l-46 5-35 18-30-9-78 24-46 52-36-35L0 521Z" />
            </g>
          ))}
        </g>
        <path fill="var(--near)" d="M0 312q167 76 331 130l118 17 132 81H0Zm1440 17q-220 39-362 123l-91 17-124 71h577Z"/>
        <g fill="var(--near)">
          <use href="#fir" transform="translate(82 378) scale(2.8 4)" />
          <use href="#fir" transform="translate(151 395) scale(1.75 2.6)" />
          <use href="#fir" transform="translate(1221 430) scale(1.5 2.2)" />
          <use href="#fir" transform="translate(1343 386) scale(2.1 3.6)" />
          <use href="#fir" transform="translate(1403 391) scale(2.9 4.7)" />
        </g>
        <path fill="var(--cloud)" d="m409 376 199-4-117 6zm320 15 355-12-170 11zm-135 26 370-12-132 10-68-3zm-74 21 147-4-48 4Z" />
      </svg>
      <svg className="lake-sail" viewBox="0 0 90 128">
        <path fill="var(--near)" d="M12 83h70L69 92H23zm34-78h2v80h-2z" />
        <path fill="#fff8e4" d="M43 8v71H6Q34 51 43 8Z" />
        <path fill="#f69358" d="M51 18v61h29Q61 52 51 18Z" />
        <path fill="#df5a38" d="M48 4v8l17-4Z" />
        <path opacity=".65" fill="var(--near)" d="M3 95h74l-20 3H23Zm15 8h48l-31 3z" />
        <path opacity=".65" fill="var(--cloud)" d="M24 107h45l-19 3H31zm15 8h32l-19 4zm-18 7h30l-13 3Z" />
      </svg>
    </div>
  );
});
