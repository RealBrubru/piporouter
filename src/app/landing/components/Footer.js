"use client";

import BrandMark from "@/shared/components/BrandMark";

export default function Footer() {
  return (
    <footer className="border-t border-[#35435a] bg-[#120f0d] pt-16 pb-8 px-6">
      <div className="max-w-7xl mx-auto">
        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-8 mb-16">
          {/* Brand */}
          <div className="col-span-2 lg:col-span-2">
            <div className="flex items-center gap-3 mb-6">
              <BrandMark size={28} />
              <h3 className="text-white text-lg font-bold">PipoRouter</h3>
            </div>
            <p className="text-gray-500 text-sm max-w-xs mb-6">
              The unified endpoint for AI generation. Connect, route, and manage your AI providers with ease.
            </p>
            <div className="flex gap-4">
              <a className="text-gray-400 hover:text-white transition-colors" href="https://github.com/RealBrubru/piporouter" target="_blank" rel="noopener noreferrer">
                <span className="material-symbols-outlined">code</span>
              </a>
            </div>
          </div>
          
          {/* Product */}
          <div className="flex flex-col gap-4">
            <h4 className="font-bold text-white">Product</h4>
            <a className="text-gray-400 hover:text-[#38bdf8] text-sm transition-colors" href="#features">Features</a>
            <a className="text-gray-400 hover:text-[#38bdf8] text-sm transition-colors" href="/dashboard">Dashboard</a>
            <a className="text-gray-400 hover:text-[#38bdf8] text-sm transition-colors" href="https://github.com/RealBrubru/piporouter/blob/master/docs/fork/ROADMAP.md" target="_blank" rel="noopener noreferrer">Roadmap</a>
          </div>
          
          {/* Resources */}
          <div className="flex flex-col gap-4">
            <h4 className="font-bold text-white">Resources</h4>
            <a className="text-gray-400 hover:text-[#38bdf8] text-sm transition-colors" href="https://github.com/RealBrubru/piporouter/blob/master/DOCKER.md" target="_blank" rel="noopener noreferrer">Documentation</a>
            <a className="text-gray-400 hover:text-[#38bdf8] text-sm transition-colors" href="https://github.com/RealBrubru/piporouter" target="_blank" rel="noopener noreferrer">GitHub</a>
          </div>
          
          {/* Legal */}
          <div className="flex flex-col gap-4">
            <h4 className="font-bold text-white">Legal</h4>
            <a className="text-gray-400 hover:text-[#38bdf8] text-sm transition-colors" href="https://github.com/RealBrubru/piporouter/blob/master/LICENSE" target="_blank" rel="noopener noreferrer">MIT License</a>
          </div>
        </div>
        
        {/* Bottom */}
        <div className="border-t border-[#35435a] pt-8 flex flex-col md:flex-row justify-between items-center gap-4">
          <p className="text-gray-600 text-sm">PipoRouter builds on 9Router by decolua and contributors.</p>
          <div className="flex gap-6">
            <a className="text-gray-600 hover:text-white text-sm transition-colors" href="https://github.com/RealBrubru/piporouter" target="_blank" rel="noopener noreferrer">GitHub</a>
          </div>
        </div>
      </div>
    </footer>
  );
}

