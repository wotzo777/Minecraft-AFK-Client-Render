# Use a lightweight Node.js base image
FROM node:18-bullseye-slim

# Install system dependencies for the 'canvas' library
# (Required by prismarine-viewer and mineflayer-canvas)
RUN apt-get update && apt-get install -y \
    libcairo2-dev \
    libpango1.0-dev \
    libjpeg-dev \
    libgif-dev \
    librsvg2-dev \
    build-essential \
    python3 \
    && rm -rf /var/lib/apt/lists/*

# Set the working directory
WORKDIR /app

# Copy package files and install dependencies
COPY package*.json ./
RUN npm install --production

# Copy the rest of the application code
COPY . .

# Ensure the msa_profiles directory exists
RUN mkdir -p msa_profiles

# Expose the port (Render will use its own, but we document 3000)
EXPOSE 3000

# Start the server
CMD ["npm", "start"]
