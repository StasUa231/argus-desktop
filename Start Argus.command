#!/bin/bash
cd "$(dirname "$0")"

if [ ! -d "node_modules" ]; then
    echo "First time setup - installing dependencies, this takes a minute..."
    npm install
    if [ $? -ne 0 ]; then
        echo ""
        echo "Install failed. Make sure Node.js is installed: https://nodejs.org"
        read -p "Press Enter to close..."
        exit 1
    fi
fi

echo "Starting Argus..."
npm start
