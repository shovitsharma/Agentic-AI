# Use a lightweight Node.js image
FROM node:20-alpine

# Set working directory
WORKDIR /app

# Copy package files first (for caching)
COPY package.json package-lock.json* ./

# Install dependencies
RUN npm install --production

# Copy the rest of your source code
COPY . .

# Expose backend port
EXPOSE 3000

# Run the app
CMD ["node", "server.js"]
