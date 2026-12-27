// Shared by the extension panel and the isolated stack view.
(() => {
  const sin = Math.sin, pi = Math.PI;
  const cl = x => Math.min(1, Math.max(0, x));
  const ease = x => cl(x) ** 2 * (3 - 2 * cl(x));
  const pulse = (x, a, b) => sin(pi * cl((x - a) / (b - a))) ** 2;
  const active = new WeakMap();
  let serial = 0;
  const durations = { idle: 4500, read: 4000, classify: 3600, clean: 4200,
    rest: 4800, done: 1450, refill: 2200, risk: 1500 };

  function show(host, scene, size, progress = 0) {
    if (!host) return;
    const previous = active.get(host);
    if (!scene) {
      if (previous) host.replaceChildren();
      active.delete(host);
      return;
    }
    if (previous?.scene === scene && host.firstElementChild === previous.surface && (!previous.reduced || previous.progress === progress)) {
      previous.progress = progress;
      return;
    }
    const state = { scene, progress };
    active.set(host, state);
    const id = 'rn-oolo-' + (++serial);
    const loop = ['classify', 'clean', 'rest'].includes(scene);
    const reduced = !globalThis.requestAnimationFrame || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    state.reduced = reduced;
    // Keep a stable hit area while the SVG frames change underneath the pointer.
    const surface = document.createElement('span');
    surface.style.cssText = 'display:block;margin:auto;width:' + size + 'px;height:' + size + 'px';
    state.surface = surface;
    host.replaceChildren(surface);
    let hover = 0, lean = 0, target = 0, direction = 0;
    let gazeX = 0, gazeY = 0, aimX = 0, aimY = 0;
    const tracking = () => hover !== target || lean !== direction || gazeX !== aimX || gazeY !== aimY;
    let queued = false;
    function schedule() {
      if (queued || reduced) return;
      queued = true;
      requestAnimationFrame(tick);
    }
    function follow(event) {
      if (event.pointerType === 'touch') return;
      const box = surface.getBoundingClientRect();
      target = 1;
      const u = (event.clientX - box.left) / (box.width || size);
      const v = (event.clientY - box.top) / (box.height || size);
      direction = 2 * cl(u) - 1;
      // The eyes sit below the midpoint of the SVG, under the lid.
      aimX = 2 * cl((u - .5) * 1.8 + .5) - 1;
      aimY = 2 * cl((v - .65) * 2.2 + .5) - 1;
      schedule();
    }
    if (!reduced) {
      surface.addEventListener('pointerenter', follow);
      surface.addEventListener('pointermove', follow);
      const reset = () => {
        target = direction = aimX = aimY = 0;
        schedule();
      };
      surface.addEventListener('pointerleave', reset);
      surface.addEventListener('pointercancel', reset);
    }
    const start = performance.now();
    let last = -Infinity;
    function tick(now) {
      queued = false;
      if (active.get(host) !== state || !host.isConnected) return;
      if (host.firstElementChild !== surface || (loop && host.closest('[hidden]'))) {
        active.delete(host);
        return;
      }
      const elapsed = Math.max(0, now - start) / durations[scene];
      const t = reduced ? (scene === 'rest' ? .5 : 1) : loop ? elapsed % 1 : Math.min(1, elapsed);
      // Render the first and final poses even if the panel is collapsed.
      const moving = tracking();
      if (last === -Infinity || (t === 1 && !moving) || now - last >= (moving ? 24 : 50)) {
        const approach = (value, goal, rate = .45) => Math.abs(value - goal) < .012 ? goal : value + (goal - value) * rate;
        hover = approach(hover, target);
        lean = approach(lean, direction);
        gazeX = approach(gazeX, aimX, .7);
        gazeY = approach(gazeY, aimY, .7);
        surface.innerHTML = draw(scene, t, size, id, state.progress, hover, lean, gazeX, gazeY);
        last = now;
      }
      if (loop || t < 1 || tracking()) schedule();
    }
    tick(start);
  }

  // The same vector scene is used for the live milestone and its PNG keepsake.
  const props = {
      glasses: '<g fill="none" stroke="#41271d" stroke-width="3.5"><circle cx="79" cy="95" r="17.5"/><circle cx="117" cy="95" r="17.5"/><path d="M96 93q2-3 4 0M61 91l-9-5m82 5 9-5"/></g>',
      scope: '<g class="scope" fill="#35535a" stroke="#282124" stroke-width="4"><rect x="69" y="74" width="62" height="25" rx="10"/><circle cx="77" cy="93" r="21"/><circle cx="124" cy="93" r="21"/><path stroke="#a1e4dc" stroke-width="7" d="M65 93q1-10 11-11m36 11q1-10 11-11"/></g>',
      cinema: '<path class="beam" fill="#ffc666" d="M165 106L218 67V151L165 130Z"/><g fill="#506675" stroke="#33241c" stroke-width="4"><rect x="112" y="100" width="53" height="37" rx="6"/><circle cx="120" cy="85" r="15"/><circle cx="152" cy="85" r="15"/><path d="M165 110L178 104V132L165 125Z"/></g>'
    };
  function story(count, review = false) {
    const beach = count === 500, night = count === 1000;
    const small = count < 100;
    const cup = draw(count === 30 ? 'classify' : count === 100 ? 'done' : 'idle',
      count === 100 ? .8 : .2, 194, 'rn-chapter-tea', 0)
      .replace('<svg ', '<svg x="-7" y="-40" ');
    const sky = night ? '#232d56' : '#aadee1';
    let scene = '';
    if (beach || night) {
      scene = `<defs><linearGradient id="rn-dusk" x2="0" y2="1">
        <stop stop-color="${sky}"/><stop offset="1" stop-color="${night ? '#eea38c' : '#fff0c9'}"/></linearGradient></defs>
        <path fill="url(#rn-dusk)" d="M0 0H360V230H0Z"/>
        <circle cx="270" cy="73" r="31" fill="#fff1bf"/>
        <path fill="${night ? '#384366' : '#669ea2'}" d="M0 63L91 124 132 107 200 145 310 119 360 88V160H0Z"/>
        <path fill="${night ? '#212d4c' : '#3f9eac'}" d="M0 142H360V230H0Z"/>
        <path stroke="#fff1bf" stroke-width="2" d="M248 148h53m-40 6h18m-32 7h43m-22 8h17m-41 9h36m-26 10h15"/>
        <path fill="${night ? '#171d35' : '#ffdc9f'}" d="M0 164Q106 161 196 184T360 201V230H0Z"/>`;
      if (night) {
        scene += '<g class="rn-stars" fill="#fff3bd">';
        for (let i = 1; i < 39; i++) scene += '<circle cx="' + i*113%357 + '" cy="' + i*i*17%101 + '" r="' + (.55+i%3*.38) + '"/>';
        scene += '</g><path class="rn-comet" stroke="#fff4cd" stroke-width="2" d="M220 15l-40 21"/>';
      } else {
        scene += '<path fill="#246d69" d="M0 0H120Q81 2 56 25L59 12Q38 24 35 59L24 31Q9 54 0 99Z"/>' +
          '<g fill="none" stroke="#6e4027" stroke-width="6" stroke-linecap="round"><path d="M63 85l94 118M92 201l110-53M89 156l108 46"/><path stroke="#ef8361" stroke-width="15" d="M65 91l62 81 72-19"/></g>';
      }
    }
    const plane = '<path fill="#fffdf4" stroke="#594438" stroke-width="3" d="M27 138L327 102 140 214 114 174Z"/><path fill="#99b2c3" d="M114 174L327 102 106 208Z"/><path fill="#dce7ec" d="M327 102L106 208 140 214Z"/>';
    const poses = {10:'translate(0 0)',30:'translate(0 0)',100:'translate(90 60)',300:'translate(89 15) scale(.91)',500:'translate(41 57) rotate(-13 90 90) scale(.8)',1000:'translate(66 67) scale(.97)'};
    const hat = '<g class="rn-hat" stroke="#452825" stroke-width="3"><path fill="#ed7856" d="M40 43L59 -24 96 27Q69 28 40 43Z"/><path d="M51 6L73 -3M46 24L83 10" stroke="#ffedb0" stroke-width="7"/><circle cx="59" cy="-24" r="8" fill="#ffce59"/></g>';
    const glasses = '<path transform="rotate(-3 90 87)" fill="#212130" stroke="#261711" stroke-width="3" d="M48 75h84v5h-5q-4 29-32 14l-4-12h-4l-5 13q-27 13-30-15h-4Z"/><path stroke="white" stroke-width="3" d="M60 87l7-7m35 7 7-7"/>';
    if (count === 100) scene += '<path class="rn-stars" stroke="#eda347" stroke-width="7" fill="none" d="M86 72l-16-18m10 51-28 4m215-41 20-15m-16 56 26 8M97 161l-14 20m171-21 15 17"/>';
    scene += '<g class="rn-actor"><g transform="' + poses[count] + '">' + cup +
      (review ? (beach ? props.scope : props.cinema) : beach ? glasses : count === 100 ? hat : '') + '</g>' + (count === 300 ? plane : '') + '</g>';
    if (night && !review) scene += '<g class="rn-friend" transform="translate(189 119) scale(.45)">' + plane + '</g>';
    return '<svg width="360" height="230" viewBox="' + (small ? '0 -10 180 165' : '0 0 360 230') +
      '" stroke-linejoin="round" stroke-linecap="round">' + scene + '</svg>';
  }

  // Animate a stable SVG tree. Each performance owns its clock and dies with its host.
  const performances = new WeakMap();
  function stopMotion(host) {
    const frame = performances.get(host);
    if (frame) cancelAnimationFrame(frame);
    performances.delete(host);
  }

  function perform(host, scene) {
    stopMotion(host);
    const plane = scene === 'flight';
    const duration = { nod: 2300, rush: 2200, rewind: 2300, return: 2100, sleep: 3000, sendoff: 2700, peek: 3200, stir: 3400, flight: 4800, album: 4200,
      glasses: 3300, scope: 3500, cinema: 4600 }[scene];
    if (!duration) return;
    const cup = draw(scene === 'sleep' ? 'rest' : 'idle', scene === 'sleep' ? .45 : 0, 194, 'rn-motion-' + (++serial), 0)
      .replace('<svg ', '<svg x="1" y="-32" ');
    host.innerHTML = '<svg class="rn-motion" aria-hidden="true" viewBox="-8 -16 230 198" stroke-linecap="round" stroke-linejoin="round">' +
      '<g class="rn-wind" stroke="#fff4cd" fill="none" stroke-width="3"><path d="M-4 128Q-43 133 -85 128"/><path d="M10 144Q-15 151 -45 148"/></g>' +
      cup + '<g class="rn-prop">' + (props[scene] || '') + '</g><g class="rn-paper"></g></svg>';
    const svg = host.firstElementChild;
    const paper = svg.querySelector('.rn-paper');
    const prop = svg.querySelector('.rn-prop');
    const wind = svg.querySelector('.rn-wind');
    const body = svg.querySelector('.rn-oolo-body');
    const straw = body.querySelector('.rn-straw');
    const eyes = body.querySelector('.rn-eyes');
    const liquid = body.querySelector('[clip-path] path');
    const shadow = svg.querySelector('ellipse');
    const move = (node, transform) => node.setAttribute('transform', transform);
    const path = (node, d) => node.setAttribute('d', d);
    wind.setAttribute('opacity', 0);
    if (plane) {
      paper.innerHTML = '<path fill="#96b4cb" stroke="#513d37" stroke-width="2"/><path fill="#fffdf4" stroke="#513d37" stroke-width="2.6"/><path fill="#dceaf5" stroke="#513d37" stroke-width="2"/><path fill="#577b98"/>';
      shadow.setAttribute('opacity', 0);
    }
    if (scene === 'sleep') prop.innerHTML = '<path fill="#737ab9" stroke="#33241c" stroke-width="4" d="M46 44Q102 -39 168 31Q139 22 143 39Z"/><circle fill="#fff" cx="167" cy="31" r="10"/>';
    if (scene === 'rewind') prop.innerHTML = '<path fill="#f6bd56" stroke="#5d3925" stroke-width="3" d="M54 49V7L24 28ZM28 49V7L0 28Z"/>';
    if (scene === 'return' || scene === 'sendoff') prop.innerHTML = '<path fill="#fffaf0" stroke="#62463a" stroke-width="3" d="M0 24L132 0 60 81 42 49Z"/><path fill="#8ca7c1" d="M42 49L132 0 38 73Z"/><path fill="#d7e4ec" d="M132 0L38 73 60 81Z"/>';
    if (scene === 'return' || scene === 'sendoff') {
      paper.innerHTML = '<rect width="82" height="87" rx="6" fill="#fffaf0" stroke="#62463a" stroke-width="3"/><path fill="#92c2c1" d="M8 8H74V67H8Z"/><circle cx="57" cy="25" r="10" fill="#ffefbe"/><path fill="#477877" d="M8 56L32 24L48 48L61 37L74 55V67H8Z"/>';
    }
    if (scene === 'album') paper.innerHTML = '<path fill="#af5835" stroke="#4d2c20" stroke-width="3" d="M23 101Q61 91 103 107Q140 91 184 102L184 161Q138 152 103 169Q57 152 23 161Z"/><path fill="#fff5d9" stroke="#8d663d" stroke-width="2" d="M27 95Q66 86 103 102Q139 86 180 95V153Q141 146 103 161Q65 146 27 153Z"/><path d="M103 103V160" stroke="#cca577" stroke-width="3"/><path fill="#83bdbb" d="M36 101L92 107V142L36 136Z"/><circle fill="#ffecaa" cx="49" cy="111" r="6"/><path fill="#366364" d="M36 133L58 112L72 128L80 121L92 136V142L36 136Z"/><path fill="#eda778" d="M114 108L171 101V136L114 143Z"/><circle fill="#fff1b8" cx="152" cy="114" r="9"/><path fill="#95574d" d="M114 133L129 119L145 129L170 121V136L114 143Z"/><path fill="#fff7df" stroke="#b9986f" stroke-width="1.5"/><path fill="#abc8a6"/>';
    const reels = [];
    if (scene === 'cinema') {
      for (const wheel of prop.querySelectorAll('circle')) {
        const x = Number(wheel.getAttribute('cx'));
        const reel = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        reel.innerHTML = [0, 1, 2, 3].map(i =>
          '<circle fill="#efe2c9" r="3.6" cx="' + (x + 8 * Math.cos(i*pi/2)) + '" cy="' + (85 + 8 * sin(i*pi/2)) + '"/>').join('');
        prop.appendChild(reel);
        reels.push({ reel, x });
      }
    }

    const reduced = !globalThis.requestAnimationFrame || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const start = performance.now();
    function tick(now) {
      if (!svg.isConnected || host.closest('[hidden]')) return;
      const t = reduced ? .53 : cl((now - start) / duration);
      const ramp = (a, b) => ease((t - a) / (b - a));
      const arc = (a, b) => sin(pi * cl((t - a) / (b - a)));
      const glance = ramp(.08, .16) - ramp(.49, .58);
      const turn = ramp(.41, .49) - ramp(.75, .84);
      const blink = arc(.21, .25) ** 2 + arc(.72, .76) ** 2;
      const breath = sin(4*pi*t);
      let x = 7*glance - 5*turn, y = -3*glance;
      let tilt = -3 + 4*sin(2*pi*t), press = 0, lift = 0;

      if (scene === 'rush' || scene === 'rewind') {
        x = 12 * Math.tanh(3 * sin(t * 7 * pi));
        tilt = 7 * sin(t * 7 * pi - .65);
        if (scene === 'rewind') move(prop, `translate(${-14*breath} 0)`);
      } else if (scene === 'nod' || scene === 'sleep') {
        press = .15 * (arc(.16,.4) + .65*arc(.47,.71));
        y = press * 42;
        tilt = scene === 'sleep' ? -10 + 3*breath : 3*breath;
      } else if (scene === 'return' || scene === 'sendoff') {
        const travel = scene === 'return' ? 1-ramp(.02,.65) : ramp(.24,.97);
        move(prop, `translate(${108+165*travel} ${104-140*travel-30*arc(.2,.66)}) rotate(${-18*travel}) scale(.65)`);
        const unfold = scene === 'return' ? ramp(.55,.8) : 1-ramp(.06,.32);
        prop.setAttribute('opacity', 1-unfold);
        paper.setAttribute('opacity', unfold);
        move(paper, `translate(122 ${105-26*unfold}) rotate(${15-9*unfold}) scale(.85 ${.04+.81*unfold})`);
        x = 9;
        y = 8 - 18*travel;
        press = .12*arc(.5,.8);
      } else if (scene === 'peek') {
        tilt += 12*glance - 6*turn;
        x = 12*glance + 5*turn;
        y = -6*glance + 5*turn;
        lift = 8*arc(.1, .43);
      } else if (scene === 'stir') {
        press = .14*arc(.14, .31) + .1*arc(.54, .63);
        lift = 17*arc(.29, .55);
        y = -9*arc(.1, .55);
      } else if (scene === 'album') {
        // The turning page projects onto a narrower arc as it passes the spine.
        const flip = ramp(.28, .62), angle = pi*flip, height = sin(angle);
        const edge = 103 + 76*Math.cos(angle), mid = (edge + 103)/2;
        const top = 95 - 26*height, low = 153 - 19*height;
        x = 9 - 20*ramp(.25, .56) + 11*ramp(.69, .83);
        y = 3*arc(.1, .85);
        tilt = -2 + 6*glance - 10*arc(.4, .71);
        lift = 12 + 14*arc(.27, .67);
        const print = paper.lastElementChild;
        path(print.previousElementSibling, `M103 102Q${mid} ${80-33*height} ${edge} ${top}L${edge} ${low}Q${mid} ${144-29*height} 103 161Z`);
        path(print, 'M111 108L170 102V137L111 143Z M120 135L132 119L143 129L154 116L165 131Z');
        print.setAttribute('fill-rule', 'evenodd');
        move(print, `translate(103 ${-25*height}) scale(${Math.cos(angle)} 1) translate(-103 0)`);
        print.setAttribute('fill', flip > .5 ? '#7bafb4' : '#eeb78c');
        move(paper, `translate(0 ${19 + 42*(1-ramp(.02,.2)) + 2*breath}) rotate(${-3*height} 103 150) translate(0 10) scale(1 .9)`);
      } else if (plane) {
        const fold = ramp(.07,.25), crease = ramp(.16,.33);
        const tip = 208 + 9*crease, wing = 123 - 32*fold + 10*arc(.52,.81), tail = 163 - 27*crease;
        path(paper.children[0], `M15 ${wing}L${tip} 82L88 155Z`);
        path(paper.children[1], `M15 ${wing}L${tip} 82L82 ${tail}L${15+67*fold} 165Z`);
        path(paper.children[2], `M82 ${tail}L${tip} 82L${204-106*crease} 165Z`);
        path(paper.children[3], `M82 ${tail}L${tip} 82L78 159Z`);
        move(paper, 'translate(0 15)');
        wind.setAttribute('opacity', arc(.64,.91));
        x = 12*ramp(.18,.29);
        y = 7 - 13*ramp(.42,.59);
        tilt = -6 + 12*arc(.16,.3) - 9*arc(.58,.76);
        press = .19*arc(.12,.23) + .1*arc(.325,.43);
        lift = 23*arc(.2,.36) + 21*ramp(.16,.34);
      } else if (scene === 'glasses') {
        x = 2*glance - 2*turn;
        y = 1.5*glance - 2*turn;
        tilt = -6 + 10*glance - 6*turn;
        press = .08*arc(.26,.47);
      } else if (scene === 'scope') {
        tilt = -6 + 13*glance - 7*turn;
        lift = 4*arc(.1,.54);
      } else if (scene === 'cinema') {
        for (const { reel, x } of reels) move(reel, `rotate(${640*t} ${x} 85)`);
        prop.firstElementChild.setAttribute('opacity', .76 + .18*sin(10*pi*t));
      }

      const sy = 1 - press + .022*breath, sx = 1 + (1-sy)*.56;
      const pose = `rotate(${tilt}) scale(${sx} ${sy})`;
      move(body, `translate(90 ${135-lift}) ${pose} translate(-90 -135)`);
      shadow.setAttribute('rx', 40-lift*.6);
      move(eyes, `translate(${90+x} ${87+y}) scale(${1/sx} ${(1-.9*blink)/sy})`);
      if (scene === 'glasses' || scene === 'scope' || scene === 'sleep') move(prop, `translate(98 ${143-lift}) ${pose} translate(-98 -143)`);
      const bend = tilt*.45 + 5*sin(6*pi*t-.72) + lift*.4;
      const spin = scene === 'stir' ? Math.cos(4*pi*ramp(.12,.68)) : 1;
      move(straw, `translate(96 41) rotate(${bend}) scale(${spin} 1) translate(-96 -41)`);
      const slosh = tilt*.65 + 3*sin(8*pi*t-.9);
      path(liquid, `M35 ${103+slosh}Q64 ${103-slosh*1.3} 90 103T145 ${103-slosh}V145H35Z`);
      if (!reduced && t < 1) performances.set(host, requestAnimationFrame(tick));
      else performances.delete(host);
    }
    tick(start);
    return duration;
  }

  globalThis.RNOolo = { show, story, perform, stopMotion };
  const symbol = document.getElementById('rn-tea-cup');
  if (symbol?.localName === 'symbol' && document.getElementById('rn-sponsor-modal')) {
    symbol.innerHTML = draw('idle', 0, 24, 'rn-oolo-icon', 0);
  }
  function draw(scene,t,n,id,progress,hover = 0,lean = 0,gazeX = 0,gazeY = 0){
   const tiny=n<=24,ink='#25140f',w=tiny?6:3.8,wh='#fff9dd',lid='#794329'
   let sy=1+.014*sin(t*2*pi),jump=0,angle=0,x=0,y=0,smile=0,fill=.43
   const blink=pulse(t,.84,.92),hold=ease((t-.08)/.23)-ease((t-.68)/.25)
   if(scene==='read'){
     sy+=.14*hold;
     angle=10*hold;
     x=6*hold;
     y=-2*hold;
     fill=.16+.75*ease(t/.8)
   }
   if(scene==='classify'){
     x=6*(2*ease((t-.16)/.19)-2*ease((t-.39)/.09)+2*ease((t-.55)/.21)-ease(t/.15)-ease((t-.8)/.17));
     angle=x*.85;
     y=3*ease((t-.41)/.07)-3*ease((t-.8)/.17);
     fill=.84
   }
   if(scene==='clean'){
     let press=pulse(t,.03,.22)+pulse(t,.32,.55)+pulse(t,.64,.84);
     sy+=-.19*press+.07*(pulse(t,.22,.33)+pulse(t,.55,.64)+pulse(t,.84,.97));
     fill=.84-.68*cl(progress)
   }
   if(scene==='rest'){
     let nap=ease((t-.05)/.34)-ease((t-.78)/.21);
     sy-=nap*(.20+.028*sin(t*5*pi));
     angle=-4*nap;
     smile=-nap;
     y=6*nap;
     fill=.84-.68*cl(progress)
   }
   if(scene==='done'){
     jump=22*Math.max(0,sin(pi*cl((t-.23)/.34)));
     sy+=-.25*pulse(t,.05,.23)+.09*pulse(t,.2,.34)-.18*pulse(t,.51,.67)+.055*pulse(t,.67,.81);
     smile=ease((t-.15)/.12)-ease((t-.73)/.22);
     angle=-jump*.32;
     fill=.19
   }
   if(scene==='refill'){
     let bow=ease((t-.33)/.24)-ease((t-.65)/.25);
     sy-=.22*bow;
     angle=6*bow;
     y=10*bow;
     smile=.93*bow;
   }
   if(scene==='risk'){
     const close=ease(t/.52);
     smile=-close;
     sy=1-.14*close;
     angle=3*close;
     fill=.38
   }
   if(scene==='done'&&t>.72)smile=1
   if(scene==='refill')fill=.09+.87*ease(t/.55)
   // Sleeping and safety poses stay closed, with only a small nod.
   if (scene === 'rest' || scene === 'risk') {
     sy -= .045 * hover;
     angle += 3 * lean;
   } else {
     sy += .065 * hover;
     angle += 9 * lean;
     // Follow the pointer ahead of the body, overriding automatic glances.
     x = x * (1 - hover) + 19 * gazeX;
     y = y * (1 - hover) + 14 * gazeY;
     if (scene === 'done' || scene === 'refill') smile *= 1 - hover;
   }
   const sx=1+(1-sy)*.64
   const p=(d,f='none',s=ink,z=w)=>'<path d="'+d+'" fill="'+f+'" stroke="'+s+'" stroke-width="'+z+'"/>'
   const el=(x,y,a,b,f)=>'<ellipse cx="'+x+'" cy="'+y+'" rx="'+a+'" ry="'+b+'" fill="'+f+'"/>'
   const shape='M43 53Q49 91 57 125Q59 135 91 135Q120 135 123 125Q133 88 136 48Z'
   const h=132-70*fill,a=sin(t*6*pi)*(scene==='done'?5:1.8)-angle*.64
   const fluid='M35 '+(h-a)+' Q63 '+(h+a*1.6)+' 90 '+h+' T145 '+(h+a)+' V145H35Z'
   let s='<defs><clipPath id="'+id+'">'+p(shape,wh,'none')+'</clipPath></defs>'+el(90,139,41*sx-jump*.56,4,'#311d1728')
   s+='<g class="rn-oolo-body" transform="translate(90 '+(135-jump)+') rotate('+(angle-3)+') scale('+sx+' '+sy+') translate(-90 -135)">'
   const bend=scene==='classify'?sin(4*pi*t)*13:scene==='rest'?-hold*9:scene==='done'?sin(6*pi*t)*11:sin(2*pi*t)*5
   const x1=105+bend+lean*6,dy=scene==='classify'?5*Math.cos(4*pi*t):scene==='rest'?hold*6:0
   const tube='M96 41L'+x1+' '+(14+dy)+'L'+(x1+18)+' '+(6+dy)
   const shut=scene==='risk'?ease(t/.35):0
   s+='<g class="rn-straw" transform="translate(0 '+(shut*37)+')" opacity="'+(1-shut)+'">'+p(tube,'none',ink,tiny?13:11)+p(tube,'none','#f8ae52',tiny?6:5)+'</g>'
   s+=p(shape,wh,'none')+'<g clip-path="url(#'+id+')">'+
   '<g opacity=".52">'+p(fluid,'#f8b13d','none')+'</g>'+p('M45 51L137 46L136 57Q88 55 56 66L69 137H43Z','#4d30141c','none')+'</g>'+p(shape)
   const lift=scene==='rest'?hold*7:scene==='risk'?10*(1-ease((t-.25)/.32)):0
   s+='<g transform="translate(0 '+(-lift)+') rotate('+(-lift*.65)+' 90 45)">'
   s+=p('M44 48L49 33Q87 22 130 29L135 43Z',lid)+p('M34 49Q84 31 144 41L143 53Q83 45 37 63Z',lid)
   if(!tiny)s+=p('M53 35Q83 27 119 30','none','#ffffff40',1.7)
   s+='</g>'
   if(scene==='rest')for (let k = 0; k < 2; k++) {
   const u=(t*1.75+k*.5)%1
   s+='<g transform="translate('+(64+k*17)+' '+(27-28*u)+')" opacity="'+(hold*sin(pi*u))+'">'+p('M0 0C-11 -10 11 -16 0 -26','none','#b08b63',4)+'</g>'

   }
   if(scene==='refill')s+='<g transform="translate(143 '+(56-30*ease((t-.5)/.35))+')" opacity="'+pulse(t,.42,1)+'">'+p('M0 9Q-20 -4 -9 -10Q-4 -13 0 -7Q6 -13 11 -8Q16 -1 0 9Z','#e9586b','none')+'</g>'
   { // Counteract the body squash so both eyes stay parallel and equally tall.
   const cx=90+x*.72,cy=87+y*.72+(scene==='clean'?2*hold:0)
   const gap=12
   const h=25*(1+.08*(scene==='read'?hold:0))*(1-.92*(scene==='clean'?0:blink))
   const weight=10
   const color=ink
   s+='<g class="rn-eyes" transform="translate('+cx+' '+cy+') scale('+(1/sx)+' '+(1/sy)+')">'

   for(const side of [-1,1]){
     const pos=side*gap
     if(Math.abs(smile)>.45){
       s+=p('M'+(pos-6)+' 0q6 '+(-10*smile)+' 12 0','none',color,4.8)
     }else{
       const len=Math.max(.01,h-weight)
       s+=p('M'+pos+' '+(-len/2)+'v'+len,'none',color,Math.min(weight,h))
     }
   }
   s+='</g>'
   }
   return '<svg aria-hidden="true" style="display:block;margin:auto;pointer-events:none" viewBox="'+(tiny?'8 -35 166 190':'-7 -40 194 194')+'" width="'+n+'" height="'+n+'" stroke-linejoin="round" stroke-linecap="round">'+s+'</g></svg>'
  }

})();
