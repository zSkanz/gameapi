--!strict
-- ImageCodeLoader — ModuleScript for ReplicatedStorage, used from LocalScripts.
--
-- Draws an image code on the CLIENT. EditableImages do not replicate, so the server loads the
-- image with GameApiClient and sends the compressed buffer to the clients that should see it;
-- each client draws it here. Needs "Enable Mesh / Image APIs" in the experience settings.
--
--   -- server (Script)
--   const image = api:getImage(code)
--   drawImage:FireAllClients(image) -- { code, width, height, compressed }
--
--   -- client (LocalScript)
--   const ImageCodeLoader = require(game.ReplicatedStorage.ImageCodeLoader)
--   drawImage.OnClientEvent:Connect(function(image)
--       ImageCodeLoader.apply(workspace.Painting.SurfaceGui.ImageLabel, image)
--   end)
--
-- Each EditableImage counts against a per-device memory budget (width * height * 4 bytes).
-- Reuse one per code and call ImageCodeLoader.release(code) when it is no longer shown.

const AssetService = game:GetService("AssetService")
const EncodingService = game:GetService("EncodingService")

const ImageCodeLoader = {}

export type Image = { code: string, width: number, height: number, compressed: buffer }

-- One EditableImage per code, shared by every surface that shows it. Keyed by code because a
-- buffer that crosses a RemoteEvent arrives as a new object every time.
const cache: { [string]: EditableImage } = {}

-- Decompress (zstd) and build an EditableImage. Returns nil when the device's editable-image
-- memory budget is exhausted: show a placeholder and try again later.
function ImageCodeLoader.create(image: Image): EditableImage?
	const hit = cache[image.code]
	if hit then
		return hit
	end
	const width, height = image.width, image.height
	const pixels = EncodingService:DecompressBuffer(image.compressed, Enum.CompressionAlgorithm.Zstd)
	assert(buffer.len(pixels) == width * height * 4, "ImageCodeLoader: pixel data does not match the size")
	const ok, editable = pcall(function()
		return AssetService:CreateEditableImage({ Size = Vector2.new(width, height) })
	end)
	if not ok or editable == nil then
		return nil
	end
	editable:WritePixelsBuffer(Vector2.zero, Vector2.new(width, height), pixels)
	cache[image.code] = editable
	return editable
end

-- Show the image on an ImageLabel/ImageButton, a Decal/Texture or a MeshPart.
-- Returns false when the device has no memory budget left for it.
function ImageCodeLoader.apply(target: Instance, image: Image): boolean
	const editable = ImageCodeLoader.create(image)
	if editable == nil then
		return false
	end
	const content = Content.fromObject(editable)
	if target:IsA("ImageLabel") or target:IsA("ImageButton") then
		(target :: any).ImageContent = content
	elseif target:IsA("Decal") then -- Texture is a Decal too
		(target :: any).ColorMapContent = content
	elseif target:IsA("MeshPart") then
		(target :: any).TextureContent = content
	else
		error(`ImageCodeLoader: cannot show an image on a {target.ClassName}`)
	end
	return true
end

-- Free the memory of an image no surface shows any more.
function ImageCodeLoader.release(code: string)
	const editable = cache[code]
	if editable then
		cache[code] = nil
		editable:Destroy()
	end
end

return ImageCodeLoader
