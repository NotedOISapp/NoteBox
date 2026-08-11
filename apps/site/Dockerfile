FROM nginx:1.29.5-alpine
COPY apps/site/nginx.conf /etc/nginx/conf.d/default.conf
COPY apps/site/index.html /usr/share/nginx/html/index.html
COPY apps/site/assets /usr/share/nginx/html/assets
COPY apps/site/privacy /usr/share/nginx/html/privacy
COPY apps/site/terms /usr/share/nginx/html/terms
COPY apps/site/support /usr/share/nginx/html/support
EXPOSE 8080
