FROM dockerdemo/chrome-node:latest
USER root
RUN apt-get update -qq && apt-get install -y --no-install-recommends ffmpeg xdotool && rm -rf /var/lib/apt/lists/*
RUN apt-get update -qq && apt-get install -y --no-install-recommends xclip && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /home/chrome/.fluxbox /etc/X11/fluxbox /home/chrome/.config/gtk-3.0 /home/chrome/.config/gtk-4.0 \
 && printf '\nsession.screen0.toolbar.visible: false\nsession.screen0.toolbar.autoHide: true\n' >> /etc/X11/fluxbox/init \
 && cp /etc/X11/fluxbox/init /home/chrome/.fluxbox/init \
 && printf '[app] (class=Google-chrome)\n  [Deco]\t{NONE}\n  [Dimensions]\t{1280 800}\n[end]\n[app] (class=Chromium)\n  [Deco]\t{NONE}\n  [Dimensions]\t{1280 800}\n[end]\n' > /home/chrome/.fluxbox/apps \
 && ( [ -f /etc/X11/fluxbox/keys ] && grep -vE 'StartMoving|StartResizing' /etc/X11/fluxbox/keys > /home/chrome/.fluxbox/keys || printf '!mouse actions disabled for multi-window isolation\n' > /home/chrome/.fluxbox/keys ) \
 && printf '[Settings]\ngtk-decoration-layout=:\n' > /home/chrome/.config/gtk-3.0/settings.ini \
 && printf '[Settings]\ngtk-decoration-layout=:\n' > /home/chrome/.config/gtk-4.0/settings.ini \
 && sed -i 's/"--lang=zh-CN"/"--lang=${CHROME_LANG:-en-US}"/' /usr/local/bin/entrypoint.sh \
 && sed -i 's/"--no-sandbox"/"--no-sandbox" "--test-type"/' /usr/local/bin/entrypoint.sh \
 && chown -R chrome:chrome /home/chrome/.fluxbox /home/chrome/.config
ENV CHROME_LANG=en-US LANG=en_US.UTF-8 LANGUAGE=en_US:en LC_ALL=C.UTF-8
USER chrome