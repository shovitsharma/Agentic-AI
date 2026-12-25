import cloudinary from "../config/cloudinary.js";

const uploadToCloudinary = async (filePath) => {
    try {
        const res = await cloudinary.uploader.upload(filePath);
        return { url: res.secure_url, publicId: res.public_id };
    } catch (e) {
        console.log('cloudinary upload failed');
        throw new Error('cloudinary upload failed');
    }
};

export default uploadToCloudinary;
