FROM dockerdemo/chrome-node:latest
USER root
RUN apt-get update -qq && apt-get install -y --no-install-recommends ffmpeg xdotool && rm -rf /var/lib/apt/lists/*
RUN apt-get update -qq && apt-get install -y --no-install-recommends xclip && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /home/chrome/.fluxbox /etc/X11/fluxbox \
 && printf '\nsession.screen0.toolbar.visible: false\nsession.screen0.toolbar.autoHide: true\n' >> /etc/X11/fluxbox/init \
 && cp /etc/X11/fluxbox/init /home/chrome/.fluxbox/init \
 && printf '[app] (class=Google-chrome)\n  [Deco]\t{NONE}\n  [Position]\t(UPPERLEFT)\t{0 0}\n  [Maximized]\t{yes}\n[end]\n[app] (class=Chromium)\n  [Deco]\t{NONE}\n  [Position]\t(UPPERLEFT)\t{0 0}\n  [Maximized]\t{yes}\n[end]\n' > /home/chrome/.fluxbox/apps \
 && sed -i 's/"--lang=zh-CN"/"--lang=${CHROME_LANG:-en-US}"/' /usr/local/bin/entrypoint.sh \
 && chown -R chrome:chrome /home/chrome/.fluxbox
ENV CHROME_LANG=en-US LANG=en_US.UTF-8 LANGUAGE=en_US:en LC_ALL=C.UTF-8
USER chrome