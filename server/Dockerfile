FROM node:22-slim

WORKDIR /app

# Install production and dev dependencies (nodemon used for local dev)
COPY package.json package-lock.json ./
RUN npm ci

# Copy application source and local English + Hindi Tesseract models
COPY . .

EXPOSE 5001

CMD ["npm", "run", "dev"]
