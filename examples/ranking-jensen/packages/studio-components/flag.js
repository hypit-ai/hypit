export function renderFlag(_item, { space }) {
  const { width, height } = space.frame;
  return {
    region: { x: 0, y: 0, width, height },
    visual: {
      html: `<div data-flag>
        <div data-pole></div>
        <div data-cloth><div data-stripe></div></div>
      </div>`,
      css: `
        :scope > [data-flag] {
          position: absolute; inset: 0; overflow: hidden;
          background: radial-gradient(ellipse at 53% 42%, #425a68, #18232e 75%);
        }
        [data-pole] {
          position: absolute; left: 21%; top: 19%; width: 1%; height: 68%;
          border-radius: 999px; background: #e8d8a4;
        }
        [data-cloth] {
          position: absolute; left: 22%; top: 23%; width: 56%; height: 41%;
          border-radius: 0 9% 15% 0; transform-origin: left center;
          background: linear-gradient(105deg, #d2a752, #fad177 42%, #ab693c);
          overflow: hidden;
        }
        [data-flag][data-portrait] [data-cloth] {
          width: 61%; height: 31%; top: 29%;
        }
        [data-stripe] {
          position: absolute; inset: 53% 0 0; background: #ac3c46;
          clip-path: polygon(0 48%, 100% 0, 100% 56%, 0 100%);
        }
      `,
      setup: `
        const panel = root.querySelector('[data-flag]');
        const cloth = root.querySelector('[data-cloth]');
        const seconds = value => Number(value.ticks) * value.timeBase.numerator / value.timeBase.denominator;
        return (_localFrame, _outputFrame, { time, space }) => {
          const { width, height } = space.frame;
          const source = seconds(time.source);
          const item = seconds(time.item);
          const duration = seconds(time.itemDuration);
          const envelope = Math.max(0, Math.min(1, item / .4, (duration - item) / .4));
          const wave = Math.sin(source * Math.PI * 3);
          panel.toggleAttribute('data-portrait', width < height);
          cloth.style.transform = 'scaleX(' + envelope * (.96 + .04 * wave) + ') skewY(' + 6 * wave + 'deg)';
        };
      `,
    },
  };
}
